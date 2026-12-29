"""Sessions the phone kept for itself (no PC in reach), handed over afterwards: pulsescape/sources/kept.py.

The phone's half (web/phone/keep.js) is tested in test_keep_phone.py, which also sends chunks
made by the JavaScript through this intake.
"""

import datetime as dt
import json

import pytest
from fastapi.testclient import TestClient

from pulsescape.app import create_app
from pulsescape.protocol import encode_frame
from pulsescape.recording.reader import list_recordings, resolve
from pulsescape.signal.analyze import analyze_recording
from pulsescape.sources import kept
from simphone import CAMERA_REPORT, SIM_HELLO, synthetic_frames

SESSION = "0d5c1b1e-kept-test-0001"
START_MS = dt.datetime(2026, 1, 2, 12, 30, 5).timestamp() * 1000  # when the phone kept its first record


def control(message, t_ms):
    return (kept.CONTROL, t_ms, json.dumps(message).encode("utf-8"))


def kept_session(seconds=20, session=SESSION):
    """The chunks a phone would hold after `seconds` of measuring: about a second each."""
    frames = synthetic_frames(seconds)
    chunks, records = [], [control({**SIM_HELLO, "session": session}, START_MS), control(CAMERA_REPORT, START_MS + 1)]
    for i, f in enumerate(frames):
        records.append((kept.FRAME, START_MS + f.t_capture_ms + 3.0, encode_frame(f)))
        if i % 30 == 29:
            if i == 299:
                records.append(control({"type": "reference", "t_ms": f.t_send_ms, "bpm": 72, "note": "entered on the phone"}, START_MS + f.t_capture_ms + 4.0))
            chunks.append(kept.pack_chunk(records))
            records = []
    if records:
        chunks.append(kept.pack_chunk(records))
    return chunks, len(frames)


@pytest.fixture
def client():
    return TestClient(create_app())


def send(client, chunks, frames, session=SESSION):
    for n, chunk in enumerate(chunks):
        answer = client.post(f"/api/kept/{session}/{n}", content=chunk)
        assert answer.status_code == 200 and answer.json()["next"] == n + 1, answer.text
    return client.post(f"/api/kept/{session}/finish", json={"frames": frames, "chunks": len(chunks)})


def test_the_page_can_ask_whether_the_pc_is_there(client):
    assert client.get("/api/kept").json() == {"takes": True, "being_taken": 0}


def test_a_chunk_reads_back_as_it_was_packed():
    records = [(kept.CONTROL, 1.5, b'{"type":"hello"}'), (kept.FRAME, 2.25, bytes(range(200))), (kept.FRAME, 3.0, b"")]
    assert kept.unpack_chunk(kept.pack_chunk(records)) == records
    for broken in (b"XXXX", kept.pack_chunk(records)[:-1], kept.pack_chunk(records)[:10], kept.MAGIC + b"\x09" + bytes(12)):
        with pytest.raises(kept.KeptError):
            kept.unpack_chunk(broken)


def test_a_kept_session_becomes_an_ordinary_recording(client, isolated_recordings):
    chunks, frames = kept_session(20)
    answer = send(client, chunks, frames)
    assert answer.status_code == 200, answer.text
    name = answer.json()["recording"]
    assert name == "2026-01-02_12-30-05"  # named after the time it was MADE on the phone, not handed over
    assert answer.json()["frames"] == frames
    assert [r.name for r in list_recordings()] == [name]
    assert not (isolated_recordings / kept.INCOMING / SESSION).exists()  # nothing left half-made

    rec = resolve(name)
    assert rec.meta["session_id"] == SESSION and rec.meta["hello"]["userAgent"] == "pulsescape-simulator"
    assert rec.meta["camera_report"]["type"] == "camera_report"
    assert rec.meta["created"] == "2026-01-02T12:30:05"
    assert rec.meta["kept_on_phone"]["frames"] == frames and rec.meta["kept_on_phone"]["chunks"] == len(chunks)
    assert "kept on the phone" in rec.meta["segments"][0]["client"]
    assert "No video" in rec.meta["note"]
    assert sum(1 for _ in rec.frames()) == frames
    kinds = [e["message"]["type"] for e in rec.events()]
    assert kinds == ["hello", "camera_report", "reference"]
    assert [r["bpm"] for r in rec.references()] == [72]
    # ...and the pulse maths reads it like any other: the simulated heart rate is found.
    assert analyze_recording(rec).summary()["face"]["bpm_median"] == pytest.approx(72, abs=2)


def test_a_chunk_sent_twice_is_not_written_twice(client):
    chunks, frames = kept_session(5)
    assert client.post(f"/api/kept/{SESSION}/0", content=chunks[0]).json()["next"] == 1
    assert client.post(f"/api/kept/{SESSION}/0", content=chunks[0]).json()["next"] == 1  # the answer got lost: sent again
    assert client.post(f"/api/kept/{SESSION}/1", content=chunks[1]).json()["next"] == 2
    assert client.post(f"/api/kept/{SESSION}/0", content=chunks[0]).json()["next"] == 2  # the phone began again: carry on from 2
    for n in range(2, len(chunks)):
        client.post(f"/api/kept/{SESSION}/{n}", content=chunks[n])
    answer = client.post(f"/api/kept/{SESSION}/finish", json={"frames": frames, "chunks": len(chunks)})
    assert answer.status_code == 200
    assert sum(1 for _ in resolve(answer.json()["recording"]).frames()) == frames


def test_a_chunk_out_of_turn_is_refused_and_says_which_is_wanted(client):
    chunks, _ = kept_session(5)
    client.post(f"/api/kept/{SESSION}/0", content=chunks[0])
    answer = client.post(f"/api/kept/{SESSION}/3", content=chunks[3])
    assert answer.status_code == 409 and answer.json() == {"expected": 1}


def test_counts_that_differ_make_no_recording(client):
    chunks, frames = kept_session(5)
    for n, chunk in enumerate(chunks[:-1]):  # the last chunk never arrives
        client.post(f"/api/kept/{SESSION}/{n}", content=chunk)
    answer = client.post(f"/api/kept/{SESSION}/finish", json={"frames": frames, "chunks": len(chunks)})
    assert answer.status_code == 409 and answer.json()["expected"] == len(chunks) - 1
    assert list_recordings() == []
    # The missing one arrives after all: now it is whole.
    client.post(f"/api/kept/{SESSION}/{len(chunks) - 1}", content=chunks[-1])
    assert client.post(f"/api/kept/{SESSION}/finish", json={"frames": frames, "chunks": len(chunks)}).status_code == 200
    assert len(list_recordings()) == 1


def test_after_a_server_restart_the_phone_is_told_to_begin_again(client, isolated_recordings):
    chunks, frames = kept_session(5)
    client.post(f"/api/kept/{SESSION}/0", content=chunks[0])
    client.post(f"/api/kept/{SESSION}/1", content=chunks[1])
    kept.reset()  # the server forgot (restarted); its half-made folder is still on the disk
    assert (isolated_recordings / kept.INCOMING / SESSION).is_dir()
    assert client.post(f"/api/kept/{SESSION}/2", content=chunks[2]).json() == {"expected": 0}
    assert client.post(f"/api/kept/{SESSION}/finish", json={"frames": frames, "chunks": len(chunks)}).json() == {"expected": 0}
    answer = send(client, chunks, frames)
    assert answer.status_code == 200
    assert sum(1 for _ in resolve(answer.json()["recording"]).frames()) == frames  # not the two old chunks twice
    assert len(list_recordings()) == 1


def test_a_session_handed_over_before_is_not_written_again(client):
    chunks, frames = kept_session(5)
    name = send(client, chunks, frames).json()["recording"]
    # The answer to "finish" never reached the phone: it tries again from the start.
    again = client.post(f"/api/kept/{SESSION}/0", content=chunks[0])
    assert again.status_code == 200 and again.json() == {"already": name, "frames": frames}
    assert client.post(f"/api/kept/{SESSION}/finish", json={"frames": frames, "chunks": len(chunks)}).json()["recording"] == name
    assert len(list_recordings()) == 1


def test_two_sessions_made_in_the_same_second_get_two_folders(client):
    chunks, frames = kept_session(3)
    other = "0d5c1b1e-kept-test-0002"
    first = send(client, chunks, frames).json()["recording"]
    second = send(client, kept_session(3, other)[0], frames, other).json()["recording"]
    assert (first, second) == ("2026-01-02_12-30-05", "2026-01-02_12-30-05_2")


def test_what_is_not_a_kept_chunk_is_refused(client):
    assert client.post("/api/kept/../../etc/0", content=b"x").status_code in (400, 404, 405)  # never reaches the intake
    assert client.post("/api/kept/short/0", content=kept.MAGIC).status_code == 400  # not a session id
    assert client.post(f"/api/kept/{SESSION}/0", content=b"not a chunk").status_code == 400
    assert client.post(f"/api/kept/{SESSION}/0", content=bytes(kept.MAX_CHUNK_BYTES + 1)).status_code == 413
    assert client.post(f"/api/kept/{SESSION}/finish", json={"frames": 0, "chunks": 0}).status_code == 409
    assert list_recordings() == []


def test_a_frame_that_cannot_be_read_is_left_out_and_said(client):
    chunks, frames = kept_session(3)
    chunks.append(kept.pack_chunk([(kept.FRAME, START_MS + 4000, b"garbage")]))
    answer = send(client, chunks, frames + 1)
    assert answer.status_code == 200
    rec = resolve(answer.json()["recording"])
    assert sum(1 for _ in rec.frames()) == frames and rec.meta["kept_on_phone"]["unreadable_frames"] == 1
