"""Step 5: recording to disk, reading back, timing report, CSV export, CLI."""

import csv
import json

import numpy as np
import pytest
from fastapi.testclient import TestClient

from pulsescape.__main__ import main
from pulsescape.app import create_app
from pulsescape.protocol import encode_frame
from pulsescape.recording.reader import Recording, list_recordings
from pulsescape.recording.writer import RECORD_HEADER, RecordingWriter, new_recording_dir
from pulsescape.timing import TimingTracker, format_timing_report, timing_report

HELLO = {"type": "hello", "session": "sess-1", "patches": ["forehead", "cheek_right", "cheek_left"],
         "userAgent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) Version/27.0.1 Mobile Safari/604.1"}


def send_frames(ws, make_frame, indices):
    for i in indices:
        ws.send_bytes(encode_frame(make_frame(i, patches=3, t_capture_ms=1000.0 + i * 1000 / 30)))


def sync(ws):
    """Ping and wait for the pong: everything sent before has been handled."""
    ws.send_text(json.dumps({"type": "ping", "t0": 1.0}))
    assert ws.receive_json()["type"] == "pong"


# --- writer and reader ----------------------------------------------------------

def test_recorded_bytes_read_back_exactly(make_frame, isolated_recordings):
    payloads = [encode_frame(make_frame(i, patches=3)) for i in range(20)]
    w = RecordingWriter(new_recording_dir(), {"patches": {"patches": [{"id": "a"}]}})
    for k, p in enumerate(payloads):
        w.write_frame(p, 1_700_000_000_000_000_000 + k)
    w.write_event({"type": "hello"}, 5)
    w.close()

    rec = Recording(w.dir)
    raw = list(rec.raw_frames())
    assert [p for _, p in raw] == payloads
    assert raw[3][0] == 1_700_000_000_000_000_003
    assert [f.frame_index for f in rec.frames()] == list(range(20))
    assert next(rec.events())["message"] == {"type": "hello"}
    assert rec.meta["format"] == 1 and not rec.truncated


def test_cut_off_final_record_is_detected_and_skipped(make_frame, isolated_recordings):
    w = RecordingWriter(new_recording_dir(), {})
    for i in range(5):
        w.write_frame(encode_frame(make_frame(i)), i)
    w.close()
    with open(w.dir / "frames.bin", "ab") as f:  # as if the server died mid-write
        f.write(RECORD_HEADER.pack(5000, 99) + b"partial")
    rec = Recording(w.dir)
    assert len(list(rec.frames())) == 5
    assert rec.truncated


def test_recording_folders_never_collide(isolated_recordings):
    a = new_recording_dir()
    a.mkdir()
    b = new_recording_dir()
    assert a != b and b.name.startswith(a.name)


# --- timing report ----------------------------------------------------------------

def test_timing_report_counts_each_kind_of_missing_frame(make_frame):
    t = TimingTracker()
    rng = np.random.default_rng(0)
    presented, index, ts = 0, 0, 0.0
    for k in range(300):
        if k == 100:
            presented += 2  # phone busy: 2 camera frames never processed...
            ts += 2 * 1000 / 30  # ...so its capture times jump by 2 extra frames
        if k == 200:
            index += 1  # processed but lost on the way (1 frame)
            presented += 1
            ts += 1000 / 30
        f = make_frame(index, presented=presented + 1, t_capture_ms=ts + rng.normal(0, 0.5))
        f.t_send_ms = ts + 15.0
        f.t_received_ns = int((ts + 15.0 + 5000.0 + 8.0) * 1e6)  # PC clock = phone + 5 s; 8 ms transit
        t.add(f)
        presented += 1
        index += 1
        ts += 1000 / 30
    for rtt, err in [(20.0, 3.0), (6.0, 0.4), (7.0, -0.3), (40.0, 9.0)]:
        t.add_clock_sample(rtt, 5000.0 + err)  # slow round trips measure the offset worse

    r = timing_report(t)
    assert r["frames"] == 300
    assert r["fps"] == pytest.approx(300 / (r["duration_s"] + 0), rel=0.02)
    assert r["skipped_by_phone"] == 2
    assert r["lost_in_transit"] == 1
    assert r["missing_frames"] == 3 and r["timestamp_gaps"] == 2
    assert r["jitter_ms"] > 0
    assert r["clock"] == "captureTime"
    assert r["latency_ms"]["p50"] == pytest.approx(8.0, abs=0.5)  # fast samples only
    text = "\n".join(format_timing_report(r))
    assert r["never_processed"] == 2
    assert "lost in transit 1, never processed on phone 2" in text and "network latency p50" in text


# --- live sessions ------------------------------------------------------------------

def test_live_session_is_recorded_with_everything(make_frame, isolated_recordings):
    client = TestClient(create_app())
    with client.websocket_connect("/ws/phone") as ws:
        ws.send_text(json.dumps(HELLO))
        welcome = ws.receive_json()
        assert welcome["type"] == "welcome" and welcome["recording"]
        send_frames(ws, make_frame, range(30))
        ws.send_text(json.dumps({"type": "camera_report", "attempts": [], "after": {"width": 720, "height": 1280}}))
        ws.send_text(json.dumps({"type": "clock", "rtt_ms": 6.0, "offset_ms": 1.7e12, "t_ms": 900.0}))
        sync(ws)

    (rec,) = list_recordings()
    assert rec.name == welcome["recording"]
    assert len(list(rec.frames())) == 30
    assert rec.meta["hello"]["session"] == "sess-1"
    assert rec.meta["camera_report"]["after"]["width"] == 720
    assert [p["id"] for p in rec.meta["patches"]["patches"]] == ["forehead", "cheek_right", "cheek_left"]
    assert rec.meta["timing"]["frames"] == 30
    assert rec.meta["segments"][0]["disconnected"] is not None
    kinds = [e["message"]["type"] for e in rec.events()]
    assert kinds == ["hello", "camera_report", "clock"]  # pings are not recorded


def test_reconnect_with_same_session_continues_the_recording(make_frame, isolated_recordings):
    client = TestClient(create_app())
    with client.websocket_connect("/ws/phone") as ws:
        ws.send_text(json.dumps(HELLO))
        first = ws.receive_json()["recording"]
        send_frames(ws, make_frame, range(10))
        sync(ws)
    with client.websocket_connect("/ws/phone") as ws:  # Wi-Fi blip, same page
        ws.send_text(json.dumps(HELLO))
        assert ws.receive_json()["recording"] == first
        send_frames(ws, make_frame, range(15, 25))  # frames 10-14 never arrived
        sync(ws)

    (rec,) = list_recordings()
    assert len(list(rec.frames())) == 20
    assert len(rec.meta["segments"]) == 2
    assert rec.meta["timing"]["lost_in_transit"] == 5


def test_overlapping_connections_do_not_lose_frames(make_frame, isolated_recordings):
    """The phone reconnects before the server has noticed the old link died."""
    client = TestClient(create_app())
    with client.websocket_connect("/ws/phone") as old:
        old.send_text(json.dumps(HELLO))
        old.receive_json()
        send_frames(old, make_frame, range(5))
        sync(old)
        with client.websocket_connect("/ws/phone") as new:
            new.send_text(json.dumps(HELLO))
            new.receive_json()
            old.close()  # old link finally closes while the new one is active
            send_frames(new, make_frame, range(5, 15))
            sync(new)
    (rec,) = list_recordings()
    assert len(list(rec.frames())) == 15


def test_a_new_page_load_starts_a_new_recording(make_frame, isolated_recordings):
    client = TestClient(create_app())
    for sid in ("page-1", "page-2"):
        with client.websocket_connect("/ws/phone") as ws:
            ws.send_text(json.dumps({**HELLO, "session": sid}))
            ws.receive_json()
            send_frames(ws, make_frame, range(3))
            sync(ws)
    assert len(list_recordings()) == 2


# --- export and CLI --------------------------------------------------------------------

def test_csv_export_and_cli(make_frame, isolated_recordings, capsys):
    client = TestClient(create_app())
    with client.websocket_connect("/ws/phone") as ws:
        ws.send_text(json.dumps(HELLO))
        name = ws.receive_json()["recording"]
        send_frames(ws, make_frame, range(40))
        sync(ws)

    main(["export", name])
    with open(isolated_recordings / name / "frames.csv", newline="") as f:
        rows = list(csv.DictReader(f))
    assert len(rows) == 40
    assert {"timestamp_ms", "forehead_g", "cheek_left_pixels", "cheek_right_clipped"} <= set(rows[0])
    assert rows[1]["clock"] == "captureTime" and float(rows[1]["forehead_g"]) > 0

    capsys.readouterr()
    main(["recordings"])
    listing = capsys.readouterr().out
    assert name in listing and "iPhone Safari 27.0.1" in listing
    main(["timing", name])
    assert "40 frames" in capsys.readouterr().out
