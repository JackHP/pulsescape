"""Server robustness: slow viewers, replay races, damaged recordings, floods.

Each test reproduces a failure found in a review of the code.
"""

import asyncio
import json

import pytest
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from pulsescape import hub as hub_module
from pulsescape.app import create_app
from pulsescape.hub import HUB, Hub
from pulsescape.recording.reader import resolve
from pulsescape.sources import live
from pulsescape.sources.replay import replay
from tests.simphone import SIM_HELLO, write_paced_recording
from tests.test_step7 import FakeViewer


class StuckViewer(FakeViewer):
    async def send_text(self, text):
        await asyncio.sleep(3600)  # a page that stopped reading


def test_one_stuck_viewer_cannot_hold_up_the_others(monkeypatch):
    monkeypatch.setattr(hub_module, "SEND_TIMEOUT_S", 0.1)
    hub = Hub()
    stuck, fine = StuckViewer([]), FakeViewer([])
    hub.viewers.update({stuck, fine})

    async def scenario():
        await asyncio.wait_for(hub.broadcast({"type": "status", "phone": "waiting"}), 2)

    asyncio.run(scenario())  # was: waited forever
    assert fine.sent == [{"type": "status", "phone": "waiting"}]
    assert stuck not in hub.viewers  # dropped


def test_two_replay_requests_at_once_leave_one_replay_running():
    a, b = write_paced_recording(10), write_paced_recording(10)

    async def scenario():
        await HUB.start_replay(a, 0.5)  # one already running...
        await asyncio.sleep(0.05)
        await asyncio.gather(HUB.start_replay(a, 0.5), HUB.start_replay(b, 0.5))  # ...then two requests at once
        await asyncio.sleep(0.05)
        running = [t for t in asyncio.all_tasks() if t.get_coro().__name__ == "replay" and not t.done()]
        await HUB.stop_replay()
        await asyncio.sleep(0.05)
        left = [t for t in asyncio.all_tasks() if t.get_coro().__name__ == "replay" and not t.done()]
        return len(running), len(left)

    assert asyncio.run(scenario()) == (1, 0)  # was 2 running, 1 untracked


def test_a_cut_off_recording_is_reported_as_such():
    name = write_paced_recording(3)
    path = resolve(name).dir / "frames.bin"
    path.write_bytes(path.read_bytes()[:-100])  # server stopped mid-write
    result = asyncio.run(replay(resolve(name), HUB, speed=None))
    assert result["outcome"] == "truncated"
    assert HUB.status["replay"]["outcome"] == "truncated"


def test_a_malformed_event_is_skipped_not_fatal():
    name = write_paced_recording(3)
    events = resolve(name).dir / "events.jsonl"
    with open(events, "a", encoding="utf-8") as f:
        f.write(json.dumps({"t_received_ns": 1_700_000_000 * 10**9 + 5, "message": {"type": "clock"}}) + "\n")
    result = asyncio.run(replay(resolve(name), HUB, speed=None))
    assert result["outcome"] == "finished" and result["frames"] == 90


def test_a_replay_that_crashes_says_failed(monkeypatch):
    name = write_paced_recording(3)

    def broken(*args):
        raise OSError("disk unplugged")

    monkeypatch.setattr(HUB, "phone_frame", broken)
    result = asyncio.run(replay(resolve(name), HUB, speed=None))
    assert result["outcome"] == "failed"
    assert HUB.status["phone"] == "replay failed"


def test_a_recording_still_being_written_cannot_be_replayed():
    session, segment, _ = live._start_or_resume({"type": "hello", "session": "busy"}, "test")
    try:
        error = asyncio.run(HUB.start_replay(session.writer.name, 1.0))
        assert error and "still being recorded" in error
    finally:
        live._finish_segment(session, segment)


def test_huge_control_messages_are_not_recorded():
    client = TestClient(create_app())
    with client.websocket_connect("/ws/phone") as phone:
        phone.send_text(json.dumps(SIM_HELLO))
        name = phone.receive_json()["recording"]
        phone.send_text(json.dumps({"type": "note", "junk": "x" * 200_000}))
        phone.send_text(json.dumps({"type": "ping", "t0": 0}))
        assert phone.receive_json()["type"] == "pong"
    assert "junk" not in (resolve(name).dir / "events.jsonl").read_text(encoding="utf-8")


def test_events_stop_with_the_recording_when_the_disk_is_nearly_full():
    session, segment, _ = live._start_or_resume({"type": "hello", "session": "full"}, "test")
    try:
        session.writer.stopped_reason = "disk nearly full"
        session.writer.write_event({"type": "note", "text": "should not be written"}, 1)
        session.writer.flush()
        assert "should not be written" not in (session.writer.dir / "events.jsonl").read_text(encoding="utf-8")
    finally:
        live._finish_segment(session, segment)


def test_phone_connections_are_capped(monkeypatch):
    monkeypatch.setattr(live, "MAX_PHONE_CONNECTIONS", 2)
    client = TestClient(create_app())
    with client.websocket_connect("/ws/phone"), client.websocket_connect("/ws/phone"):
        with pytest.raises(WebSocketDisconnect):
            with client.websocket_connect("/ws/phone") as third:
                third.receive_text()
