"""Phase 2 end to end: frames with region colours -> hub -> "map" messages.

The phone part (protocol v2), the map maths and the viewer are tested on
their own elsewhere; these tests check the joins: the hub keeps a map buffer
per session, sends a map about once a second with the same honesty rules as
the Phase 1 results, the simulator's known pattern comes back out, a replay
gives exactly the live map, and baselines can be saved, chosen and compared.
"""

import asyncio
import dataclasses
import json

import numpy as np
import pytest
from fastapi.testclient import TestClient


from pulsescape import config
from pulsescape import hub as hub_module
from pulsescape.app import create_app
from pulsescape.hub import HUB, STALE_S, Hub
from pulsescape.livemap import LiveMap, map_of_recording
from pulsescape.protocol import encode_frame
from pulsescape.recording.reader import resolve
from pulsescape.regions import load_regions
from pulsescape.simulate import canonical_landmarks, fake_frame
from pulsescape.sources.replay import replay
from pulsescape.synthetic import demo_pattern, region_colours, skin_colour
from tests.simphone import CAMERA_REPORT, FPS, IDS, SIM_HELLO

REGIONS = load_regions()
PIXELS = 3000.0  # per region: between a real face's ~880 px and Phase 1's 5k-px patches
# (conftest.py gives every test its own empty recordings/ and baselines/ folders)


def map_frames(seconds, asymmetry=1.0, seed=0, regions=True, pulse=0.004, delay_ms=None):
    """Frames like the simulator's: patches and regions pulsing at 72 BPM, regions in the demo pattern."""
    rng = np.random.default_rng(seed)
    n = int(seconds * FPS)
    t = np.arange(n) * 1000 / FPS + rng.normal(0, 1.0, n)
    patch_rgb = np.stack([skin_colour(t, rng) for _ in IDS], axis=1)
    strength, delay = demo_pattern(REGIONS, asymmetry)
    delay = delay if delay_ms is None else delay_ms
    region_rgb = region_colours(t, rng, strength, delay, np.full(len(REGIONS), PIXELS), pulse=pulse)
    lm = canonical_landmarks()
    frames = []
    for i in range(n):
        f = fake_frame(i, t[i], t[i] + 5.0, patch_rgb[i], lm)
        if regions:
            f = dataclasses.replace(
                f, region_rgb=region_rgb[i].astype(np.float32),
                region_clipped=np.zeros(len(REGIONS), np.float32),
                region_count=np.full(len(REGIONS), int(PIXELS), np.uint32))
        frames.append(f)
    return frames, strength, delay


class FakeViewer:
    def __init__(self):
        self.sent = []

    async def send_text(self, text):
        self.sent.append(json.loads(text))


class Clock:
    def __init__(self):
        self.now = 100.0

    def __call__(self):
        return self.now


def live_hub(frames, session="s1"):
    clock = Clock()
    hub = Hub(clock)
    hub.phone_session(session, "rec-1", SIM_HELLO, IDS, None)
    for f in frames:
        hub.phone_frame(session, f)
    viewer = FakeViewer()
    hub.viewers.add(viewer)
    return hub, viewer, clock


def test_the_hub_sends_the_simulators_known_map():
    frames, strength, delay = map_frames(32, asymmetry=0.6)
    hub, viewer, _ = live_hub(frames)
    msg = asyncio.run(hub.update_map())
    assert viewer.sent == [msg]
    json.dumps(msg, allow_nan=False)  # what the viewer receives is valid JSON
    assert msg["type"] == "map" and msg["status"] == "ok"
    assert msg["recording"] == "rec-1" and msg["phone"] == "connected" and msg["baseline"] is None
    assert np.array(msg["landmarks"]).shape == (478, 3)
    assert msg["bpm"] == pytest.approx(72, abs=1.5)

    got = {r["id"]: r for r in msg["regions"]}
    assert [r["id"] for r in msg["regions"]] == [r.id for r in REGIONS]
    confident = [i for i, r in enumerate(REGIONS) if got[r.id]["confidence"] >= 0.5]
    assert len(confident) >= 0.9 * len(REGIONS)  # a steady simulated face: nearly all regions usable
    # Strength: the known pattern, up to one overall scale (units are % of brightness).
    measured = np.array([got[REGIONS[i].id]["strength"] for i in confident])
    truth = strength[confident]
    scale = np.median(measured / truth)
    assert np.allclose(measured, scale * truth, rtol=0.2)
    # Timing: the known 0-30 ms gradient, up to an overall offset (delays are relative to the reference).
    # Each delay is off by no more than its stated uncertainty allows (weak regions are
    # honestly less certain: +-15-20 ms for the 0.24-strength ones here, +-6 ms for most).
    measured_delay = np.array([got[REGIONS[i].id]["delay_ms"] for i in confident])
    delay_err = np.array([got[REGIONS[i].id]["delay_err_ms"] for i in confident])
    offset = np.median(measured_delay - delay[confident])
    z = (measured_delay - offset - delay[confident]) / delay_err
    assert np.abs(z).max() < 4 and np.median(np.abs(z)) < 1.2
    assert np.corrcoef(measured_delay, delay[confident])[0, 1] > 0.7
    # Symmetry: the left side pulses at 0.6 of the right; the index says so beyond its uncertainty.
    ratios = [p["ratio"] for p in msg["symmetry"]["pairs"] if p["ratio"] is not None]
    assert np.median(ratios) == pytest.approx(0.6, abs=0.08)
    assert msg["symmetry"]["significant"]


def test_the_heartbeat_animation_sweeps_the_right_way():
    """Upper face pulsing 150 ms later: its averaged beat (what the animation cycles) peaks later."""
    y = np.array([r.centre[1] for r in REGIONS])
    upper = y > np.median(y)
    frames, _, _ = map_frames(32, delay_ms=np.where(upper, 150.0, 0.0))
    hub, _, _ = live_hub(frames)
    msg = asyncio.run(hub.update_map())
    beats = {r["id"]: r["beat"] for r in msg["regions"]}
    assert all(beats[r.id] is not None for r in REGIONS)
    upper_beat = np.mean([beats[r.id] for r, u in zip(REGIONS, upper) if u], axis=0)
    lower_beat = np.mean([beats[r.id] for r, u in zip(REGIONS, upper) if not u], axis=0)
    n = msg["beat_samples"]
    # How many samples later the upper beat is: the circular shift that lines it up with the lower one.
    shifts = [np.dot(np.roll(lower_beat, k), upper_beat) for k in range(n)]
    shift = int(np.argmax(shifts))
    shift = shift - n if shift > n // 2 else shift
    expected = 150.0 / (60000.0 / msg["bpm"]) * n  # 150 ms of an 833 ms beat = ~5.8 samples
    assert shift > 0 and abs(shift - expected) <= 1.5


def test_a_symmetric_face_is_not_called_asymmetric():
    frames, _, _ = map_frames(32, asymmetry=1.0, seed=3)
    hub, _, _ = live_hub(frames)
    msg = asyncio.run(hub.update_map())
    assert msg["status"] == "ok" and not msg["symmetry"]["significant"]


def test_no_map_for_a_source_that_has_gone_or_gone_quiet():
    frames, _, _ = map_frames(25)
    hub, viewer, clock = live_hub(frames)
    clock.now += STALE_S + 0.5  # connected but silent
    assert asyncio.run(hub.update_map()) is None
    clock.now -= STALE_S + 0.5
    hub.phone_disconnected("s1", still_active=False)
    assert asyncio.run(hub.update_map()) is None
    assert viewer.sent == []  # the viewer keeps (and dims) the last map it had


def test_a_map_computed_for_a_source_that_changed_is_thrown_away(monkeypatch):
    frames, _, _ = map_frames(25)
    hub, viewer, _ = live_hub(frames)
    real = hub_module.map_from_snapshot

    def slow_map(snap, regions):
        hub.phone_session("s2", "rec-2", SIM_HELLO, IDS, None)  # a new phone takes over mid-computation
        return real(snap, regions)

    monkeypatch.setattr(hub_module, "map_from_snapshot", slow_map)
    assert asyncio.run(hub.update_map()) is None
    assert not [m for m in viewer.sent if m["type"] == "map"]


def test_no_heartbeat_no_map_and_nothing_to_save():
    from pulsescape.__main__ import format_map

    frames, _, _ = map_frames(25, pulse=0.0)  # skin that doesn't pulse: noise, drift, nothing else
    hub, _, _ = live_hub(frames)
    msg = asyncio.run(hub.update_map())
    assert msg["status"] == "ok" and msg["bpm"] is None
    assert all(r["confidence"] < 0.5 and r["beat"] is None for r in msg["regions"])
    assert hub.save_baseline("calm").startswith("no current map")
    assert "no heartbeat found" in format_map(msg)[0]  # the map command says so instead of crashing


def test_a_source_without_regions_says_so():
    frames, _, _ = map_frames(5, regions=False)
    hub, viewer, _ = live_hub(frames)
    msg = asyncio.run(hub.update_map())
    assert msg["status"] == "no_regions" and msg["landmarks"] is None


def test_warming_up_until_enough_face():
    frames, _, _ = map_frames(8)
    hub, _, _ = live_hub(frames)
    msg = asyncio.run(hub.update_map())
    assert msg["status"] == "warming_up" and msg["seconds"] < msg["needed"]
    json.dumps(msg, allow_nan=False)


def test_map_buffers_follow_the_sessions():
    hub = Hub()
    for i in range(hub_module.MAX_PIPELINES + 2):
        hub.phone_session(f"s{i}", f"rec-{i}", SIM_HELLO, IDS, None)
    assert set(hub.maps) == set(hub.pipelines)  # never a map buffer without its session


def record_live_map_session(client, seconds):
    """A simulated phone session (with regions) through the real phone socket."""
    frames, _, _ = map_frames(seconds, asymmetry=0.7)
    with client.websocket_connect("/ws/phone") as phone:
        phone.send_text(json.dumps(SIM_HELLO))
        name = phone.receive_json()["recording"]
        phone.send_text(json.dumps(CAMERA_REPORT))
        for frame in frames:
            phone.send_bytes(encode_frame(frame))
        phone.send_text(json.dumps({"type": "ping", "t0": 0}))
        assert phone.receive_json()["type"] == "pong"  # everything above has been handled
    return name


def test_a_camera_switch_from_the_phone_starts_the_live_buffers_afresh_and_a_replay_does_the_same():
    """Front camera for 6 s, then the phone says it switched to the rear one, then 2 s more:
    only those 2 s are left in the heart-rate, map and belief buffers (the old picture showed
    another face). A replay of the recording applies the switch at the same moment."""
    frames, _, _ = map_frames(8, asymmetry=0.7)
    hello = {**SIM_HELLO, "camera": {**SIM_HELLO["camera"], "facingMode": "user"}}
    with TestClient(create_app()).websocket_connect("/ws/phone") as phone:
        phone.send_text(json.dumps(hello))
        name = phone.receive_json()["recording"]
        for frame in frames[:6 * int(FPS)]:
            phone.send_bytes(encode_frame(frame))
        phone.send_text(json.dumps({"type": "camera_switch", "t_ms": 6000.0, "label": "Back Camera",
                                    "settings": {"facingMode": "environment", "width": 720, "height": 1280}}))
        for frame in frames[6 * int(FPS):]:
            phone.send_bytes(encode_frame(frame))
        phone.send_text(json.dumps({"type": "ping", "t0": 0}))
        assert phone.receive_json()["type"] == "pong"  # everything above has been handled

    def kept():
        sid = HUB.session_id
        return (len(HUB.pipelines[sid].snapshot().t_ms), len(HUB.maps[sid].snapshot().t_ms),
                len(HUB.beliefs[sid].snapshot().t_ms))

    assert kept() == (2 * int(FPS),) * 3
    asyncio.run(replay(resolve(name), HUB, speed=None))
    # A replay orders frames and messages by their arrival time. This test sends everything at
    # once, so a frame or two can share the switch's clock tick and land before it (a real
    # phone's frames arrive 33 ms apart).
    assert len(set(kept())) == 1 and 2 * int(FPS) - 5 <= kept()[0] <= 2 * int(FPS)


def test_replay_and_the_map_command_give_exactly_the_live_map():
    name = record_live_map_session(TestClient(create_app()), 24)
    live = json.dumps(HUB.maps[HUB.session_id].compute(), sort_keys=True)
    assert json.loads(live)["status"] == "ok"

    asyncio.run(replay(resolve(name), HUB, speed=None))
    replayed = json.dumps(HUB.maps[HUB.session_id].compute(), sort_keys=True)
    assert replayed == live  # to the last digit

    offline, _ = map_of_recording(resolve(name))
    assert json.dumps(offline, sort_keys=True) == live


def read_until(ws, wanted, limit=200):
    for _ in range(limit):
        msg = ws.receive_json()
        if wanted(msg):
            return msg
    raise AssertionError("message never arrived")


def test_viewer_saves_and_uses_a_baseline(monkeypatch):
    monkeypatch.setattr(hub_module, "STALE_S", 1e9)  # the frames below arrive all at once, then stop
    frames, _, _ = map_frames(24)
    with TestClient(create_app()) as client:  # "with" runs the server's update loop
        with client.websocket_connect("/ws/viewer") as viewer:
            listed = read_until(viewer, lambda m: m["type"] == "baselines")
            assert listed["items"] == [] and listed["active"] is None
            viewer.send_text(json.dumps({"type": "save_baseline", "name": "calm"}))
            assert "no current map" in read_until(viewer, lambda m: m["type"] == "error")["message"]
            for bad in ("../evil", "", " ", "x" * 41, 7):
                viewer.send_text(json.dumps({"type": "save_baseline", "name": bad}))
                assert "baseline names" in read_until(viewer, lambda m: m["type"] == "error")["message"]

            with client.websocket_connect("/ws/phone") as phone:
                phone.send_text(json.dumps(SIM_HELLO))
                phone.receive_json()
                for frame in frames:
                    phone.send_bytes(encode_frame(frame))
                phone.send_text(json.dumps({"type": "ping", "t0": 0}))
                # (the hub may send this phone an "estimate" in between: wait for the pong itself)
                read_until(phone, lambda m: m["type"] == "pong")

                first = read_until(viewer, lambda m: m["type"] == "map" and m["status"] == "ok")
                assert first["baseline"] is None
                viewer.send_text(json.dumps({"type": "save_baseline", "name": "calm"}))
                listed = read_until(viewer, lambda m: m["type"] == "baselines")
                assert len(listed["items"]) == 1
                viewer.send_text(json.dumps({"type": "use_baseline", "name": "calm"}))
                assert read_until(viewer, lambda m: m["type"] == "baselines")["active"] == "calm"
                compared = read_until(viewer, lambda m: m["type"] == "map" and m.get("baseline") is not None)
                assert compared["baseline"]["name"] == "calm"
                changes = compared["baseline"]["compare"]["regions"]
                assert len(changes) == len(REGIONS)
                assert not any(c["significant"] for c in changes)  # same data: no change
                viewer.send_text(json.dumps({"type": "use_baseline", "name": "nope"}))
                assert "no baseline called" in read_until(viewer, lambda m: m["type"] == "error")["message"]
                viewer.send_text(json.dumps({"type": "use_baseline", "name": None}))
                assert read_until(viewer, lambda m: m["type"] == "baselines")["active"] is None


def test_the_map_picture_is_a_mirror_view_like_the_viewer(tmp_path):
    """The subject's weaker LEFT side is drawn on the picture's LEFT (as in a mirror, and the viewer)."""
    import struct
    import zlib

    from pulsescape.mapimage import render_map_png

    frames, _, _ = map_frames(25, asymmetry=0.3)
    hub, _, _ = live_hub(frames)
    msg = asyncio.run(hub.update_map())
    out = render_map_png(msg, tmp_path / "m.png", "strength")
    data = out.read_bytes()
    width, height = struct.unpack(">II", data[16:24])
    chunks, i = b"", 8
    while i < len(data):
        n, kind = struct.unpack(">I4s", data[i:i + 8])
        if kind == b"IDAT":
            chunks += data[i + 8:i + 8 + n]
        i += 12 + n
    raw = zlib.decompress(chunks)
    stride = 1 + width * 3
    assert all(raw[r * stride] == 0 for r in range(height))  # unfiltered rows: read them directly
    img = np.frombuffer(raw, np.uint8).reshape(height, stride)[:, 1:].reshape(height, width, 3).astype(int)
    blue = (img[:, :, 2] - img[:, :, 0] > 40)  # the strength scale's blues (not grey, not white)
    lightness = img.sum(axis=2)
    left = lightness[:, : width // 2][blue[:, : width // 2]].mean()
    right = lightness[:, width // 2:][blue[:, width // 2:]].mean()
    assert left > right + 40  # weaker = lighter blue: the weak left side is on the left


# --- Review findings: each reproduced first, then fixed ---------------------------


def no_face(frame):
    return dataclasses.replace(
        frame, face_found=False, landmarks=np.zeros((0, 3), np.float32), transform=None,
        region_rgb=np.zeros((0, 3), np.float32), region_clipped=np.zeros(0, np.float32),
        region_count=np.zeros(0, np.uint32))


def test_face_lost_pauses_the_map_instead_of_repeating_the_old_one():
    frames, _, _ = map_frames(30)
    hub, viewer, _ = live_hub(frames[:750])  # 25 s with a face
    assert asyncio.run(hub.update_map())["status"] == "ok"
    assert hub.save_baseline("calm") is None
    for f in frames[750:]:  # then 5 s without: frames keep coming, the face has gone
        hub.phone_frame("s1", no_face(f))
    msg = asyncio.run(hub.update_map())
    assert msg["status"] == "paused" and msg["reason"] == "face lost" and msg["landmarks"] is None
    assert "no current map" in hub.save_baseline("later")  # nothing on screen to save


def test_part_of_the_face_hidden_pauses_with_its_reason():
    frames, _, _ = map_frames(30)
    hub, _, _ = live_hub(frames[:750])
    for f in frames[750:]:
        count = f.region_count.copy()
        count[3] = 0  # one region squeezed to nothing (head turned, or out of the picture)
        hub.phone_frame("s1", dataclasses.replace(f, region_count=count))
    msg = asyncio.run(hub.update_map())
    assert msg["status"] == "paused" and msg["reason"] == "part of the face out of view or hidden"


def test_a_short_face_loss_does_not_pause():
    frames, _, _ = map_frames(30)
    hub, _, _ = live_hub(frames[:885] + [no_face(f) for f in frames[885:]])  # last 0.5 s without a face
    assert asyncio.run(hub.update_map())["status"] == "ok"


def test_save_takes_only_the_map_on_screen():
    frames, _, _ = map_frames(25)
    hub, _, _ = live_hub(frames)
    assert asyncio.run(hub.update_map())["bpm"] is not None
    quiet, _, _ = map_frames(25, pulse=0.0, seed=5)  # same session goes on with no pulse at all
    for f in quiet:
        hub.phone_frame("s1", dataclasses.replace(f, t_capture_ms=f.t_capture_ms + 30_000))
    msg = asyncio.run(hub.update_map())
    assert msg["status"] == "ok" and msg["bpm"] is None
    assert "no current map" in hub.save_baseline("calm")  # not the older map from 25 s ago
    hub.phone_session("s2", "rec-1", SIM_HELLO, IDS, None)  # same recording name, another session
    assert "no current map" in hub.save_baseline("calm")


def test_odd_files_in_baselines_break_nothing():
    from pulsescape.baseline import list_baselines

    frames, _, _ = map_frames(25)
    hub, viewer, _ = live_hub(frames)
    asyncio.run(hub.update_map())
    assert hub.save_baseline("good") is None
    root = config.BASELINES_DIR
    (root / "noid.json").write_text(json.dumps({"name": "noid", "saved_at": "2026-01-01", "meta": {},
                                                "map": {"regions": [{"strength": 1}]}}), encoding="utf-8")
    (root / "nodate.json").write_text(json.dumps({"name": "nodate", "saved_at": None, "map": {"regions": []}}),
                                      encoding="utf-8")
    (root / "strange.json").write_text(json.dumps({"name": "strange", "saved_at": "x", "map": {"regions": [3]}}),
                                       encoding="utf-8")
    (root / "broken.json").write_text("{not json", encoding="utf-8")
    assert [i["name"] for i in list_baselines()] == ["good"]
    assert "can't be used" in hub.use_baseline("noid")
    assert hub.baseline_name is None
    msg = asyncio.run(hub.update_map())  # maps keep coming
    assert msg["status"] == "ok"


def test_a_deleted_baseline_turns_the_comparison_off_and_says_so():
    frames, _, _ = map_frames(25)
    hub, viewer, _ = live_hub(frames)
    asyncio.run(hub.update_map())
    hub.save_baseline("calm")
    hub.use_baseline("calm")
    (config.BASELINES_DIR / "calm.json").unlink()

    async def scenario():
        msg = await hub.update_map()
        await asyncio.sleep(0)  # let the queued baselines message go out
        return msg

    msg = asyncio.run(scenario())
    assert msg["baseline"] is None and hub.baseline_name is None
    told = [m for m in viewer.sent if m["type"] == "baselines"]
    assert told and told[-1]["active"] is None


def test_baseline_names_that_differ_only_in_case_never_overwrite_each_other():
    frames, _, _ = map_frames(25)
    hub, _, _ = live_hub(frames)
    asyncio.run(hub.update_map())
    assert hub.save_baseline("Rest") is None
    assert "already exists" in hub.save_baseline("rest")
    assert hub.save_baseline("Rest") is None  # the same name again: replaces it, as intended


def test_no_face_yet_is_not_no_regions():
    frames, _, _ = map_frames(3)
    hub, _, _ = live_hub([no_face(f) for f in frames])  # phone connected, face not found yet
    msg = asyncio.run(hub.update_map())
    assert msg["status"] == "warming_up" and msg["seconds"] == 0


def test_regions_must_be_ours_not_just_the_same_number():
    frames, _, _ = map_frames(25)
    clock = Clock()
    hub = Hub(clock)
    hub.phone_session("s1", "rec-1", {**SIM_HELLO, "regions": [r.id for r in REGIONS][::-1]}, IDS, None)
    for f in frames:
        hub.phone_frame("s1", f)
    hub.viewers.add(FakeViewer())
    msg = asyncio.run(hub.update_map())
    assert msg["status"] == "no_regions" and "different regions" in msg["reason"]
    hub.phone_session("s2", "rec-2", {**SIM_HELLO, "regions": []}, IDS, None)
    for f in map_frames(2, regions=False)[0]:
        hub.phone_frame("s2", f)
    assert asyncio.run(hub.update_map())["reason"] == "the phone page was opened with ?regions=0"


def test_a_recording_made_with_another_regions_json_is_not_mapped():
    from pulsescape.livemap import regions_check
    from pulsescape.regions import REGIONS_FILE

    current = json.loads(REGIONS_FILE.read_text(encoding="utf-8"))
    hello = {"regions": [r["id"] for r in current["regions"]]}
    assert regions_check(hello, current) == (True, None)
    moved = json.loads(json.dumps(current))
    moved["regions"][0]["triangles"] = moved["regions"][1]["triangles"]  # same ids, other places
    ok, reason = regions_check(hello, moved)
    assert ok is False and "different regions.json" in reason


def test_a_broken_landmark_is_no_face_and_never_breaks_the_message():
    frames, _, _ = map_frames(25)
    lm = frames[-1].landmarks.copy()
    lm[470, 0] = np.nan  # an iris point the maths never uses
    frames[-1] = dataclasses.replace(frames[-1], landmarks=lm)
    hub, viewer, _ = live_hub(frames)
    msg = asyncio.run(hub.update_map())
    assert msg["type"] == "map" and msg["status"] == "ok"
    assert np.isfinite(np.array(msg["landmarks"])).all()  # the last good face is shown

    async def nan_message():
        await hub.broadcast({"type": "map", "status": "ok", "bpm": float("nan"), "recording": "rec-1"})

    asyncio.run(nan_message())
    assert viewer.sent[-1]["type"] == "map" and viewer.sent[-1]["status"] == "error"


def disturbed_lower_face(kind, amount=0.15, seed=7):
    """32 s of frames whose lower face (jaw, chin, around the mouth: 24 regions) is disturbed from 10 s on:
    "colour": mixed with a redder, darker colour (a hand, an opening mouth); "brightness": brighter/darker."""
    from pulsescape.signal.filters import bandpass

    frames, _, _ = map_frames(32)
    rng = np.random.default_rng(seed)
    lower = np.array([r.centre[1] < -3.0 for r in REGIONS])
    swing = bandpass(rng.normal(0, 1, (len(frames), lower.sum())), FPS)
    swing *= amount / swing.std(axis=0)  # heartbeat-like speeds
    for i in range(300, len(frames)):
        rgb = frames[i].region_rgb.astype(float)
        if kind == "colour":
            mix = np.clip(np.abs(swing[i]), 0, 1)[:, None]
            rgb[lower] = rgb[lower] * (1 - mix) + np.array([120.0, 60.0, 60.0]) * mix
        else:
            rgb[lower] *= (1 + swing[i])[:, None]
        frames[i] = dataclasses.replace(frames[i], region_rgb=rgb.astype(np.float32))
    return frames, lower


def test_a_disturbed_lower_face_stays_out_of_the_reference():
    """In a real session, from one moment on, the lower face's colour swung 10-25x more than
    before (talking, or a hand), and the map lost the heartbeat for the rest of the session though
    the forehead still pulsed clearly. Disturbed regions now stay out of the reference, and say why.
    (Old maths: reference SNR 2.9 dB in this synthetic case; now > 20 dB.)"""
    frames, lower = disturbed_lower_face("colour", amount=0.3)
    hub, _, _ = live_hub(frames)
    msg = asyncio.run(hub.update_map())
    assert msg["bpm"] == pytest.approx(72, abs=1.5) and msg["reference_snr_db"] > 20
    assert msg["reference_regions"] <= len(REGIONS) - lower.sum()  # the disturbed ones stayed out
    got = {r["id"]: r for r in msg["regions"]}
    calm_ids = [r.id for r, low in zip(REGIONS, lower) if not low]
    assert sum(got[i]["confidence"] >= 0.5 for i in calm_ids) >= 0.8 * len(calm_ids)
    disturbed = [got[r.id] for r, low in zip(REGIONS, lower) if low]
    assert all(r["confidence"] < 0.5 for r in disturbed)
    assert all("colour disturbed (moving, talking or covered?)" in r["reasons"] for r in disturbed)


def test_brightness_swings_alone_disturb_nothing():
    """POS and the region weights cancel changes equal in R, G and B, so those regions stay usable."""
    frames, _ = disturbed_lower_face("brightness")
    hub, _, _ = live_hub(frames)
    msg = asyncio.run(hub.update_map())
    assert msg["reference_regions"] == len(REGIONS)
    assert sum(r["confidence"] >= 0.5 for r in msg["regions"]) == len(REGIONS)
