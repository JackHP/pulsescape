"""Step 8: replaying a recording gives exactly what the live session gave."""

import asyncio
import json
import time

import numpy as np
import pytest
from fastapi.testclient import TestClient

from pulsescape import hub as hub_module
from pulsescape.app import create_app
from pulsescape.hub import HUB
from pulsescape.pipeline import LivePipeline, compute
from pulsescape.protocol import encode_frame
from pulsescape.recording.reader import resolve
from pulsescape.sources import replay as replay_module
from pulsescape.sources.replay import replay
from pulsescape.timing import timing_report
from tests.simphone import CAMERA_REPORT, IDS, SIM_HELLO, synthetic_frames, write_paced_recording


class CheckpointPipeline(LivePipeline):
    """A LivePipeline that notes what the viewer would be sent every 75 frames."""

    log: list = []

    def add(self, frame):
        super().add(frame)
        self.n = getattr(self, "n", 0) + 1
        if self.n % 75 == 0:
            for method in ("pos", "green"):
                CheckpointPipeline.log.append(json.dumps(compute(self.snapshot(), method), sort_keys=True))


def record_live_session(client, seconds=12):
    """A simulated phone session through the real phone socket; returns the recording name."""
    with client.websocket_connect("/ws/phone") as phone:
        phone.send_text(json.dumps(SIM_HELLO))
        name = phone.receive_json()["recording"]
        phone.send_text(json.dumps(CAMERA_REPORT))
        for i, frame in enumerate(synthetic_frames(seconds)):
            phone.send_bytes(encode_frame(frame))
            if i % 30 == 0:
                clock = {"type": "clock", "rtt_ms": 6.0 + i % 4, "offset_ms": 1000.0 + i / 100, "t_ms": frame.t_send_ms}
                phone.send_text(json.dumps(clock))
        phone.send_text(json.dumps({"type": "ping", "t0": 0}))
        assert phone.receive_json()["type"] == "pong"  # everything above has been handled
    return name


def test_replay_gives_exactly_what_the_live_session_gave(monkeypatch):
    monkeypatch.setattr(hub_module, "LivePipeline", CheckpointPipeline)
    CheckpointPipeline.log = []
    name = record_live_session(TestClient(create_app()))
    assert HUB.status["phone"] == "disconnected"
    live_log, live_snap = CheckpointPipeline.log, HUB.pipeline.snapshot()
    live_timing, live_camera = timing_report(HUB.tracker), HUB.status["camera"]

    CheckpointPipeline.log = []
    result = asyncio.run(replay(resolve(name), HUB, speed=None))
    assert result == {"recording": name, "frames": 360, "bad": 0, "bad_events": 0, "outcome": "finished"}

    # Same results, to the last digit, at every checkpoint (4 x 2 methods).
    assert len(live_log) == 8 and CheckpointPipeline.log == live_log
    replay_snap = HUB.pipeline.snapshot()
    for field in ("t_ms", "rgb", "count", "usable"):
        assert np.array_equal(getattr(live_snap, field), getattr(replay_snap, field)), field
    # Same timing figures (fps, jitter, latency from the clock samples) and camera status.
    assert json.dumps(timing_report(HUB.tracker), sort_keys=True) == json.dumps(live_timing, sort_keys=True)
    assert HUB.status["camera"] == live_camera
    assert HUB.status["phone"] == "replay finished"


def test_replay_keeps_the_sessions_pace_but_shortens_long_pauses(monkeypatch):
    monkeypatch.setattr(replay_module, "MAX_WAIT_S", 1.0)
    name = write_paced_recording(3, pause_after_s=2, pause_s=10)  # 2 s, a 10 s pause, 1 s
    start = time.perf_counter()
    result = asyncio.run(replay(resolve(name), HUB, speed=10))
    elapsed = time.perf_counter() - start
    assert result["frames"] == 90
    assert 0.3 < elapsed < 1.0  # (2 + 1 + 1) s / 10 = 0.4 s, not (2 + 10 + 1) / 10 = 1.3 s


def test_a_phone_connecting_takes_over_from_a_replay():
    name = write_paced_recording(10)

    async def scenario():
        task = asyncio.create_task(replay(resolve(name), HUB, speed=1.0))
        await asyncio.sleep(0.3)
        assert HUB.status["phone"] == "replaying"
        HUB.phone_session("live-1", "rec-live", {}, IDS, None)
        return await asyncio.wait_for(task, 2)

    assert asyncio.run(scenario())["outcome"] == "taken over"
    assert HUB.session_id == "live-1" and HUB.status["phone"] == "connected"


def test_after_a_replay_the_view_returns_to_a_phone_that_is_still_connected():
    name = write_paced_recording(3)
    HUB.phone_session("live-1", "rec-live", {}, IDS, None)
    asyncio.run(replay(resolve(name), HUB, speed=None))
    assert HUB.session_id == "live-1" and HUB.status["phone"] == "connected"
    assert "replay" not in HUB.status

    HUB.phone_disconnected("live-1", still_active=False)
    asyncio.run(replay(resolve(name), HUB, speed=None))
    assert HUB.status["phone"] == "replay finished"  # no phone to return to: keep the replay's last view


def read_until(ws, wanted, limit=100):
    for _ in range(limit):
        msg = ws.receive_json()
        if wanted(msg):
            return msg
    raise AssertionError("message never arrived")


def test_viewer_lists_and_replays_recordings():
    name = write_paced_recording(15)
    with TestClient(create_app()) as client:  # "with" runs the server's update loop
        listed = client.get("/api/recordings").json()
        assert [r["name"] for r in listed] == [name] and listed[0]["simulated"]
        with client.websocket_connect("/ws/viewer") as viewer:
            assert viewer.receive_json()["phone"] == "waiting"
            for bad in ("../../Windows", "nope"):
                viewer.send_text(json.dumps({"type": "replay", "recording": bad, "speed": 1}))
                assert read_until(viewer, lambda m: m["type"] == "error")["message"].startswith("no recording called")

            viewer.send_text(json.dumps({"type": "replay", "recording": name, "speed": 4}))
            started = read_until(viewer, lambda m: m["type"] == "status")
            assert started["phone"] == "replaying" and started["recording"] == name
            assert started["device"] == "simulator (72.0 BPM), recorded"
            assert started["replay"] == {"duration_s": 15, "speed": 4.0, "position_s": 0.0, "run": 1}
            result = read_until(viewer, lambda m: m["type"] == "results" and m["status"] == "ok")
            assert result["series"]["face"]["bpm"] == pytest.approx(72, abs=2)
            assert result["replay"]["position_s"] >= 12  # the first estimate needs 12 s of face, and can come right at it
            camera = read_until(viewer, lambda m: m["type"] == "status" and m["phone"] == "replay finished")
            assert camera["camera"]["locked"] == ["whiteBalanceMode"]


def test_viewer_can_stop_a_replay():
    name = write_paced_recording(10)
    with TestClient(create_app()) as client:
        with client.websocket_connect("/ws/viewer") as viewer:
            viewer.receive_json()
            viewer.send_text(json.dumps({"type": "replay", "recording": name, "speed": 1}))
            read_until(viewer, lambda m: m["type"] == "status" and m["phone"] == "replaying")
            viewer.send_text(json.dumps({"type": "stop_replay"}))
            # (the recording's camera report may push one more "replaying" status first)
            stopped = read_until(viewer, lambda m: m["type"] == "status" and m["phone"] != "replaying")
            assert stopped["phone"] == "replay stopped"
            assert HUB.replay_task is None


# --- starting in the middle (the viewer's slider) ---------------------------------------------


def test_a_replay_started_in_the_middle_shows_what_one_from_the_start_shows_there(monkeypatch):
    name = write_paced_recording(90)
    rec = resolve(name)
    frames = list(rec.frames())
    zero_ns = frames[0].t_received_ns
    seen = {}
    real = HUB.replay_caught_up

    async def caught_up(session_id):  # the moment asked for has been reached: note what the buffers hold
        seen["snap"], seen["status"], seen["catching_up"] = HUB.pipeline.snapshot(), dict(HUB.status["replay"]), HUB.catching_up
        await real(session_id)
        seen["after"] = HUB.catching_up

    monkeypatch.setattr(HUB, "replay_caught_up", caught_up)
    result = asyncio.run(replay(rec, HUB, speed=None, start_s=70))
    assert result["outcome"] == "finished"
    # Only the minute before 1:10 and what follows was fed: 80 of the 90 s.
    assert 80 * 30 - 3 <= result["frames"] <= 80 * 30 + 3
    assert seen["status"] == {"duration_s": 90, "speed": None, "position_s": 70.0, "run": 1}
    assert seen["catching_up"] is not None and seen["after"] is None  # nothing was sent while it caught up

    # The same frames, fed from the very start up to 1:10, leave exactly this in the buffer.
    pipe = LivePipeline(IDS)
    for f in frames:
        if f.t_received_ns < zero_ns + 70 * 10**9:
            pipe.add(f)
    from_start = pipe.snapshot()
    for field in ("t_ms", "rgb", "count", "usable"):
        assert np.array_equal(getattr(from_start, field), getattr(seen["snap"], field)), field
    assert json.dumps(compute(seen["snap"]), sort_keys=True) == json.dumps(compute(from_start), sort_keys=True)


def test_the_slider_jumps_within_a_replay_without_a_word_in_between():
    name = write_paced_recording(40)
    with TestClient(create_app()) as client:
        with client.websocket_connect("/ws/viewer") as viewer:
            viewer.receive_json()
            viewer.send_text(json.dumps({"type": "replay", "recording": name, "speed": 1, "start_s": 30}))
            started = read_until(viewer, lambda m: m["type"] == "status" and m["phone"] == "replaying")
            assert started["replay"] == {"duration_s": 40, "speed": 1.0, "position_s": 30.0, "run": 1}
            # The first thing sent is already the reading of that moment (30 s were fed first), not "collecting".
            first = read_until(viewer, lambda m: m["type"] == "results")
            assert first["status"] == "ok" and first["series"]["face"]["bpm"] == pytest.approx(72, abs=2)
            assert 30 <= first["replay"]["position_s"] < 32

            # Back to 0:05, while it runs: no "replay stopped" on the way, and there the first seconds are still being collected.
            viewer.send_text(json.dumps({"type": "replay", "recording": name, "speed": 1, "start_s": 5}))
            said = []
            again = read_until(viewer, lambda m: said.append(m.get("phone")) or (m["type"] == "status" and m["replay"]["run"] == 2))
            assert again["phone"] == "replaying" and again["replay"]["position_s"] == 5.0
            assert "replay stopped" not in said
            early = read_until(viewer, lambda m: m["type"] == "results")
            assert early["status"] == "warming_up" and 4.5 <= early["seconds"] <= 6.5

            # Something that is not a place in the recording means "from the start".
            for bad in ("soon", -4, True, None):
                viewer.send_text(json.dumps({"type": "replay", "recording": name, "speed": 1, "start_s": bad}))
                at = read_until(viewer, lambda m: m["type"] == "status" and m["replay"]["run"] > again["replay"]["run"])
                assert at["replay"]["position_s"] == 0.0
                again = at
            assert len(HUB.pipelines) == 1  # each jump is a session of its own; the ones before it are not kept
            viewer.send_text(json.dumps({"type": "stop_replay"}))
            assert read_until(viewer, lambda m: m["type"] == "status" and m["phone"] != "replaying")["phone"] == "replay stopped"


def test_a_start_beyond_the_end_shows_the_end():
    name = write_paced_recording(20)
    result = asyncio.run(replay(resolve(name), HUB, speed=None, start_s=500))
    assert result["outcome"] == "finished" and result["frames"] == 0  # (the minute before 8:20 holds none of its frames)
    assert HUB.catching_up is None and HUB.status["phone"] == "replay finished"
    result = asyncio.run(replay(resolve(name), HUB, speed=None, start_s=25))
    assert result["frames"] == 600 and HUB.catching_up is None  # all of it lies in the minute before 0:25
