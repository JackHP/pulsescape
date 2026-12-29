"""Step 2: phone WebSocket, console summary, file types for the phone page."""

import json
import mimetypes

from fastapi.testclient import TestClient

from pulsescape.app import create_app
from pulsescape.protocol import encode_frame
from pulsescape.sources import live
from pulsescape.timing import RateMonitor


def test_rate_monitor_uses_phone_timestamps_and_counts_skips(make_frame):
    wall = [0.0]
    monitor = RateMonitor(1.0, clock=lambda: wall[0])
    lines = []
    for i in range(31):
        wall[0] = i / 30
        # The browser's frame counter jumps by 3 once: 2 camera frames skipped.
        line = monitor.add(make_frame(i, presented=i + 1 + (2 if i >= 20 else 0)))
        if line:
            lines.append(line)
    assert len(lines) == 1
    assert " 30.0 fps" in lines[0]
    assert "face: yes" in lines[0] and "478 landmarks" in lines[0]
    assert "clock: mediaTime" in lines[0] and "skipped 2" in lines[0]
    assert "720x1280" in lines[0]


def test_rate_monitor_waits_for_two_frames(make_frame):
    wall = [0.0]
    monitor = RateMonitor(1.0, clock=lambda: wall[0])
    wall[0] = 1.5  # first frame arrives late (GPU warm-up)
    assert monitor.add(make_frame(0)) is None
    wall[0] = 1.6
    assert "30.0 fps" in monitor.add(make_frame(1))


def test_phone_socket_hello_frames_and_bad_data(make_frame, monkeypatch, capsys):
    monkeypatch.setattr(live, "REPORT_INTERVAL_S", 0.0)  # report on every frame
    client = TestClient(create_app())
    hello = {
        "type": "hello",
        "camera": {"width": 1280, "height": 720, "frameRate": 30},
        "video": {"width": 720, "height": 1280},
        "tracker": {"delegate": "GPU", "mediapipe": "1.2.2"},
        "rvfc": True,
        "userAgent": "test-agent",
    }
    with client.websocket_connect("/ws/phone") as ws:
        ws.send_text(json.dumps(hello))
        assert ws.receive_json()["type"] == "welcome"
        for i in range(3):
            ws.send_bytes(encode_frame(make_frame(i)))
        ws.send_bytes(b"not a frame")
        # A second hello and its reply: messages are handled in order, so once
        # this welcome arrives everything above has been processed.
        ws.send_text(json.dumps(hello))
        assert ws.receive_json()["type"] == "welcome"
    out = capsys.readouterr().out
    assert "hello: camera 1280x720 @ 30 fps (frames 720x1280) | tracker GPU mediapipe 1.2.2" in out
    assert "478 landmarks" in out
    assert "bad frame #1" in out


def test_scripts_and_wasm_get_browser_friendly_types():
    client = TestClient(create_app())
    assert client.get("/phone/main.js").headers["content-type"].startswith("text/javascript")
    assert mimetypes.guess_type("x.mjs")[0] == "text/javascript"
    assert mimetypes.guess_type("x.wasm")[0] == "application/wasm"
