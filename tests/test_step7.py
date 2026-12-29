"""Step 7: live pipeline, hub and viewer, checked with simulated phone frames."""

import asyncio
import dataclasses
import json

import numpy as np
import pytest
from fastapi.testclient import TestClient

from pulsescape import hub as hub_module
from pulsescape.app import create_app
from pulsescape.hub import Hub
from pulsescape.pipeline import BUFFER_S, MIN_SECONDS, LivePipeline, compute
from pulsescape.protocol import decode_frame, encode_frame
from tests.simphone import FPS, IDS, SIM_HELLO, synthetic_frames


def fill(frames):
    pipe = LivePipeline(IDS)
    for f in frames:
        pipe.add(f)
    return pipe


# --- pipeline ----------------------------------------------------------------------

def test_live_pipeline_reads_the_simulated_heart_rate():
    result = compute(fill(synthetic_frames(20)).snapshot(), "pos")
    json.dumps(result)  # must be sendable as-is
    assert result["status"] == "ok" and result["valid"] and result["problem"] is None
    assert set(result["series"]) == {*IDS, "face"}
    for method in ("pos", "chrom"):
        assert result["compare"][method]["bpm"] == pytest.approx(72, abs=2), method
        assert result["compare"][method]["snr_db"] > 3, method
    for name, s in result["series"].items():
        assert s["bpm"] == pytest.approx(72, abs=2), name
        assert len(s["wave"]) == 10 * FPS  # last 10 s for the chart
    # The wave is in percent: the synthetic pulse is ~0.4% of brightness.
    assert 0.2 < np.abs(result["series"]["face"]["wave"]).max() < 1.5
    assert result["series"]["forehead"]["pixels"] == 5000
    assert result["series"]["face"]["pixels"] == 5000 + 4800 * (len(IDS) - 1)


def test_pipeline_warms_up_then_keeps_only_the_last_20_seconds():
    frames = synthetic_frames(30)
    pipe = fill(frames[:90])
    result = compute(pipe.snapshot())
    assert result["status"] == "warming_up"
    assert result["seconds"] == pytest.approx(3.0, abs=0.1) and result["needed"] == MIN_SECONDS
    for f in frames[90:]:
        pipe.add(f)
    snap = pipe.snapshot()
    assert snap.t_ms[-1] - snap.t_ms[0] <= BUFFER_S * 1000
    assert len(snap.t_ms) == pytest.approx(BUFFER_S * FPS, abs=2)


def test_a_gap_without_a_face_gives_no_estimate_instead_of_a_wrong_one():
    frames = synthetic_frames(20)
    frames[450:510] = [dataclasses.replace(f, face_found=False) for f in frames[450:510]]  # 2 s lost
    result = compute(fill(frames).snapshot(), "pos")
    assert result["face_fraction"] == pytest.approx(0.9, abs=0.01)
    assert result["status"] == "ok" and not result["valid"] and result["problem"] == "gaps"
    assert result["series"]["face"]["bpm"] is None
    assert result["compare"]["pos"]["bpm"] is None


def no_face_at_the_end(seconds):
    frames = synthetic_frames(20)
    n = int(seconds * FPS)
    frames[-n:] = [dataclasses.replace(f, face_found=False) for f in frames[-n:]]
    return compute(fill(frames).snapshot(), "pos")


def test_the_estimate_stops_as_soon_as_the_face_leaves():
    # Without this, "the newest 10 s" would quietly mean "the 10 s before the
    # face left" and an old heart rate would look live.
    gone = no_face_at_the_end(1.5)
    assert gone["problem"] == "face_lost" and gone["face_lost_s"] == pytest.approx(1.5, abs=0.1)
    assert gone["series"]["face"]["bpm"] is None
    blink = no_face_at_the_end(0.5)  # a brief miss (turning the head) is tolerated
    assert blink["problem"] is None and blink["series"]["face"]["bpm"] == pytest.approx(72, abs=2)


def test_brightness_bobbing_fools_green_but_not_pos_or_chrom():
    result = compute(fill(synthetic_frames(20, bob_bpm=90)).snapshot(), "green")
    assert result["compare"]["pos"]["bpm"] == pytest.approx(72, abs=2)
    assert result["compare"]["chrom"]["bpm"] == pytest.approx(72, abs=2)
    assert result["compare"]["green"]["bpm"] == pytest.approx(90, abs=2)


def test_simulator_frames_survive_the_wire():
    frame = synthetic_frames(1)[10]
    back = decode_frame(encode_frame(frame), 0)
    assert back.timestamp_ms == pytest.approx(frame.t_capture_ms)
    assert back.landmarks.shape == (478, 3)
    assert np.allclose(back.patch_rgb, frame.patch_rgb)


# --- hub -------------------------------------------------------------------------------

class FakeViewer:
    """Stands in for a viewer page's WebSocket."""

    def __init__(self, incoming):
        self.incoming = [json.dumps(m) for m in incoming]
        self.sent = []

    async def accept(self):
        pass

    async def send_text(self, text):
        self.sent.append(json.loads(text))

    async def receive_text(self):
        if not self.incoming:
            raise RuntimeError("page closed")
        return self.incoming.pop(0)


def test_viewer_can_switch_method_but_not_to_an_unknown_one():
    hub = Hub()
    page = FakeViewer([{"type": "set_method", "method": "green"}, {"type": "set_method", "method": "magic"}])
    asyncio.run(hub.viewer(page))
    assert hub.method == "green"
    assert page.sent == [{"type": "status", "phone": "waiting"}, {"type": "baselines", "items": [], "active": None}]
    assert not hub.viewers  # forgotten once the page closed


def test_hub_status_follows_the_phone():
    hub = Hub()
    safari = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 Version/18.2 Mobile/15E148"
    hub.phone_session("s1", "rec1", {"userAgent": safari}, IDS, None)
    assert hub.status["phone"] == "connected" and hub.status["device"] == "iPhone Safari 18.2"
    report = {
        "attempts": [
            {"control": "whiteBalanceMode", "result": "locked"},
            {"control": "exposureMode", "result": "not lockable"},
        ],
        "after": {"backgroundBlur": True},
    }
    hub.phone_camera("someone-else", report)
    assert hub.status["camera"] is None
    hub.phone_camera("s1", report)
    assert hub.status["camera"] == {"locked": ["whiteBalanceMode"], "not_locked": ["exposureMode"], "portrait_blur": True}

    pipe = hub.pipeline
    hub.phone_disconnected("s1", still_active=True)  # an old connection closing after a reconnect
    assert hub.status["phone"] == "connected"
    hub.phone_disconnected("s1", still_active=False)
    assert hub.status["phone"] == "disconnected"
    hub.phone_session("s1", "rec1", {}, IDS, None)  # same page reconnects: keep the data and camera
    assert hub.pipeline is pipe and hub.status["camera"]["portrait_blur"]
    hub.phone_session("s2", "rec2", {}, IDS, None)  # page reloaded: fresh start
    assert hub.pipeline is not pipe and hub.status["camera"] is None
    assert asyncio.run(hub.update()) is None  # nobody watching: no work


def test_hub_never_repeats_old_numbers_as_if_live():
    now = [100.0]
    hub = Hub(clock=lambda: now[0])
    page = FakeViewer([])
    hub.viewers.add(page)
    hub.phone_session("s1", "rec1", {}, IDS, None)
    assert asyncio.run(hub.update())["idle_s"] is None  # connected, camera not started yet
    for f in synthetic_frames(14):
        hub.phone_frame("s1", f)
    assert asyncio.run(hub.update())["status"] == "ok"
    now[0] += 5  # frames stop (screen locked) but the connection stays open
    assert asyncio.run(hub.update()) == {
        "type": "results", "status": "no_frames", "method": "pos", "recording": "rec1", "idle_s": 5.0,
    }
    hub.phone_disconnected("s1", still_active=False)
    assert asyncio.run(hub.update()) is None  # the status message says it; nothing to recompute
    assert [m["status"] for m in page.sent] == ["no_frames", "ok", "no_frames"]


# --- end to end through the server ---------------------------------------------------------

def read_until(ws, wanted, limit=100):
    for _ in range(limit):
        msg = ws.receive_json()
        if wanted(msg):
            return msg
    raise AssertionError("message never arrived")


def test_viewer_gets_live_results_from_a_simulated_phone(monkeypatch):
    monkeypatch.setattr(hub_module, "STALE_S", 60.0)  # the test sends 10 s of frames at once, then reads
    with TestClient(create_app()) as client:  # "with" runs the server's update loop
        with client.websocket_connect("/ws/viewer") as viewer:
            assert viewer.receive_json() == {"type": "status", "phone": "waiting"}
            viewer.send_text(json.dumps({"type": "set_method", "method": "chrom"}))
            with client.websocket_connect("/ws/phone") as phone:
                phone.send_text(json.dumps(SIM_HELLO))
                assert phone.receive_json()["type"] == "welcome"
                for frame in synthetic_frames(14):
                    phone.send_bytes(encode_frame(frame))
                phone.send_text(json.dumps({"type": "ping", "t0": 0}))
                assert phone.receive_json()["type"] == "pong"  # all frames handled by now

                status = read_until(viewer, lambda m: m["type"] == "status")
                assert status["phone"] == "connected" and status["simulated"]
                assert status["device"] == "simulator (72.0 BPM)" and status["recording"]
                result = read_until(
                    viewer, lambda m: m["type"] == "results" and m["status"] == "ok" and m["method"] == "chrom"
                )
                assert result["series"]["face"]["bpm"] == pytest.approx(72, abs=2)
                assert result["phone"] == "connected"
                assert result["timing"]["fps"] == pytest.approx(30, abs=0.5)
                assert result["timing"]["missing_frames"] == 0
            gone = read_until(viewer, lambda m: m["type"] == "status")
            assert gone["phone"] == "disconnected"


def test_viewer_page_is_served_and_linked():
    client = TestClient(create_app())
    page = client.get("/viewer/")
    assert page.status_code == 200 and "not a medical device" in page.text
    assert client.get("/viewer/viewer.js").headers["content-type"].startswith("text/javascript")
    assert 'href="/viewer/"' in client.get("/").text
