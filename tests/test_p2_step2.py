"""Phase 2, step 2: frames carry every skin region (protocol v2), end to end.

Phone encoder -> server decoder (v2, and old v1 recordings), the hello check,
recordings keeping the region definitions and giving the series back
exactly, and the simulator sending a known pulse map with the same
heartbeat as its patches.
"""

import asyncio
import dataclasses
import json
import shutil
import struct
import subprocess
from pathlib import Path

import numpy as np
import pytest
from fastapi.testclient import TestClient

from pulsescape.__main__ import main
from pulsescape.app import create_app
from pulsescape.frame import Frame
from pulsescape.hub import HUB
from pulsescape.patches import load_patches
from pulsescape.protocol import HEADER, ProtocolError, decode_frame, encode_frame
from pulsescape.recording.reader import Recording, list_recordings, load_region_series
from pulsescape.recording.writer import RecordingWriter, new_recording_dir
from pulsescape.regions import REGIONS_FILE, label_image, load_regions
from pulsescape.simulate import canonical_landmarks
from pulsescape.sources.live import check_definitions
from pulsescape.synthetic import BLOOD
from pulsescape.timing import RateMonitor
from tests.simphone import simulator_frames

REPO = Path(__file__).resolve().parent.parent
REGION_IDS = [r.id for r in load_regions()]
PATCH_IDS = [p.id for p in load_patches()]
R = len(REGION_IDS)


def with_regions(frame, n=R, seed=0):
    """The frame plus n regions of plausible colours (one with no pixels, as off-picture)."""
    rng = np.random.default_rng(seed)
    count = rng.integers(300, 3000, n).astype(np.uint32)
    rgb = (rng.random((n, 3)) * 255).astype(np.float32)
    if n > 1:
        count[1] = 0
        rgb[1] = 0  # what the phone sends for a region without pixels
    return dataclasses.replace(
        frame, region_rgb=rgb, region_clipped=rng.random(n).astype(np.float32) * 0.05, region_count=count
    )


def assert_same(a, b):
    """Every field identical (NaN equals NaN)."""
    for field in dataclasses.fields(a):
        x, y = getattr(a, field.name), getattr(b, field.name)
        if field.name == "t_received_ns":
            continue
        if isinstance(x, np.ndarray) or x is None:
            if x is None:
                assert y is None, field.name
            else:
                assert x.dtype == y.dtype and x.shape == y.shape, field.name
                np.testing.assert_array_equal(x, y, err_msg=field.name)
        elif isinstance(x, float):
            assert (np.isnan(x) and np.isnan(y)) or x == pytest.approx(y, rel=1e-7), field.name
        else:
            assert x == y, field.name


# --- the v2 frame format ----------------------------------------------------------------

def test_v2_round_trip_with_regions(make_frame):
    f = with_regions(make_frame(5, patches=3))
    data = encode_frame(f)
    assert len(data) == 64 + 478 * 12 + 16 * 4 + 3 * 20 + R * 20
    assert data[1] == 3  # protocol version
    assert struct.unpack_from("<H", data, 58)[0] == R  # region count where v1 had reserved bytes
    # The regions come right after the patches, same 20-byte records.
    first = 64 + 478 * 12 + 64 + 3 * 20
    r, g, b, clipped, count = struct.unpack_from("<ffffI", data, first)
    assert (r, g, b, count) == (*f.region_rgb[0].tolist(), int(f.region_count[0]))
    g_ = decode_frame(data)
    assert_same(f, g_)
    assert g_.region_rgb.shape == (R, 3) and g_.region_count[1] == 0


def test_frames_without_regions_still_work(make_frame):
    f = make_frame(2, patches=3)  # no regions: ?regions=0, or no face
    g = decode_frame(encode_frame(f))
    assert g.region_rgb.shape == (0, 3) and g.region_clipped.shape == (0,) and g.region_count.shape == (0,)
    assert_same(f, g)
    nf = decode_frame(encode_frame(make_frame(3, face=False)))
    assert not nf.face_found and nf.region_count.size == 0


def v1_bytes(f):
    """A frame exactly as the Phase 1 phone page sent it (protocol v1), built by hand."""
    header = HEADER.pack(
        1, 1, 1 if f.face_found else 0, f.frame_index, f.presented_frames,
        f.t_callback_ms, f.t_capture_ms, f.t_media_ms, f.t_send_ms, f.processing_ms,
        f.landmarks.shape[0], f.width, f.height, f.patch_rgb.shape[0], 16, 0, 0, 0,
    )
    patches = b"".join(
        struct.pack("<ffffI", *rgb, c, n) for rgb, c, n in zip(f.patch_rgb.tolist(), f.patch_clipped, f.patch_count)
    )
    return header + f.landmarks.astype("<f4").tobytes() + f.transform.astype("<f4").tobytes() + patches


def test_v1_frames_still_decode_with_empty_regions(make_frame):
    f = make_frame(9, patches=3)
    g = decode_frame(v1_bytes(f))
    assert_same(f, g)  # make_frame has no regions: equal includes the empty region arrays
    assert g.region_rgb.shape == (0, 3) and g.region_rgb.dtype == np.float32
    assert g.region_count.dtype == np.uint32


@pytest.mark.parametrize(
    "corrupt, message",
    [
        (lambda d: d[:58] + struct.pack("<H", R + 1) + d[60:], f"{R + 1} regions"),  # count disagrees with size
        (lambda d: d[:-20], "header describes"),
        (lambda d: d[:1] + bytes([4]) + d[2:], "reload the phone page"),
        (lambda d: d[:1] + bytes([0]) + d[2:], "server reads versions 1, 2, 3"),
    ],
)
def test_bad_v2_messages_are_rejected_clearly(make_frame, corrupt, message):
    with pytest.raises(ProtocolError, match=message):
        decode_frame(corrupt(encode_frame(with_regions(make_frame(1, patches=3)))))


def test_v1_frame_with_regions_appended_is_rejected(make_frame):
    """A v1 message has no regions, whatever its reserved bytes say: extra bytes don't fit."""
    f = make_frame(4, patches=3)
    data = v1_bytes(f) + bytes(20)
    with pytest.raises(ProtocolError, match="version 1: 478 landmarks, 16 transform numbers, 3 patches, 0 regions"):
        decode_frame(data)


# --- the phone's encoder ----------------------------------------------------------------

def js_frame(*args):
    out = subprocess.run(["node", str(REPO / "tests" / "js_encode_frame.mjs"), *args],
                         capture_output=True, text=True, check=True, cwd=REPO)
    return bytes.fromhex(out.stdout)


def python_twin_of_js_frame(regions):
    """The frame tests/js_encode_frame.mjs encodes, built in Python."""
    i = np.arange(478 * 3)
    lm = np.where(i % 3 == 2, -0.01 * (i % 7), (i % 100) / 100).astype(np.float32).reshape(478, 3)
    rgb = np.array([[181.5, 121.25, 99.75], [0, 0, 0], [200.125, 140.5, 110.25]], np.float32)
    return dataclasses.replace(
        Frame(
            frame_index=41, presented_frames=1234, t_callback_ms=1000.25, t_capture_ms=float("nan"),
            t_media_ms=33366.667, t_send_ms=1012.5, processing_ms=11.75, width=720, height=1280,
            face_found=True, landmarks=lm, transform=np.arange(16, dtype=np.float32) + 0.5,
            patch_rgb=np.array([[180.25, 120.5, 100.125]], np.float32),
            patch_clipped=np.array([0.01], np.float32), patch_count=np.array([5321], np.uint32),
        ),
        region_rgb=rgb if regions else np.zeros((0, 3), np.float32),
        region_clipped=np.array([0.0, 0.0, 0.125], np.float32) if regions else np.zeros(0, np.float32),
        region_count=np.array([812, 0, 4294967295], np.uint32) if regions else np.zeros(0, np.uint32),
    )


@pytest.mark.skipif(shutil.which("node") is None, reason="node not installed")
def test_phone_v2_frame_is_byte_identical_to_python():
    data = js_frame()
    f = decode_frame(data)
    assert data[1] == 3 and f.region_rgb.shape == (3, 3)
    np.testing.assert_array_equal(f.region_count, [812, 0, 4294967295])
    np.testing.assert_array_equal(f.region_rgb[2], [200.125, 140.5, 110.25])
    twin = python_twin_of_js_frame(regions=True)
    assert_same(twin, f)
    assert encode_frame(twin) == data  # the two encoders agree on every byte


@pytest.mark.skipif(shutil.which("node") is None, reason="node not installed")
def test_phone_with_regions_off_sends_r0():
    """?regions=0 on the phone page: same version, patches as usual, no regions."""
    data = js_frame("noregions")
    f = decode_frame(data)
    assert data[1] == 3 and struct.unpack_from("<H", data, 58)[0] == 0
    assert f.region_count.size == 0 and f.patch_count.tolist() == [5321]
    assert encode_frame(python_twin_of_js_frame(regions=False)) == data


# --- the server: hello check, console line, recording -----------------------------------

def test_hello_region_check():
    assert check_definitions({"patches": PATCH_IDS, "regions": REGION_IDS}, PATCH_IDS, REGION_IDS) == []
    assert check_definitions({}, PATCH_IDS, REGION_IDS) == []  # an older phone page says nothing
    (line,) = check_definitions({"regions": REGION_IDS[::-1]}, PATCH_IDS, REGION_IDS)
    assert line.startswith("WARNING: phone regions") and "reload the phone page" in line
    assert f"{R}: {REGION_IDS[0]}..{REGION_IDS[-1]}" in line  # the server's, briefly
    (line,) = check_definitions({"regions": []}, PATCH_IDS, REGION_IDS)
    assert "no skin regions" in line and "WARNING" not in line
    (line,) = check_definitions({"regions": "R01"}, PATCH_IDS, REGION_IDS)
    assert "not a list" in line


def test_hello_mismatch_warns_on_the_console(capsys):
    client = TestClient(create_app())
    with client.websocket_connect("/ws/phone") as ws:
        ws.send_text(json.dumps({"type": "hello", "patches": PATCH_IDS, "regions": REGION_IDS[:-1]}))
        assert ws.receive_json()["type"] == "welcome"
    out = capsys.readouterr().out
    assert "WARNING: phone regions" in out and f"{R - 1}: " in out


def test_console_summary_has_a_region_line(make_frame):
    wall = [0.0]
    monitor = RateMonitor(1.0, clock=lambda: wall[0], patch_ids=["a", "b", "c"])
    out = None
    for i in range(31):
        wall[0] = i / 30
        out = monitor.add(with_regions(make_frame(i, patches=3))) or out
    last = out.splitlines()[-1]
    assert last.startswith("  regions ") and f" {R} | median " in last
    assert "smallest 0 px" in last  # with_regions gives one region no pixels
    # No regions (v1, or ?regions=0): no region line.
    monitor = RateMonitor(1.0, clock=lambda: wall[0])
    wall[0] = 10.0
    monitor.add(make_frame(0))
    wall[0] = 11.0
    assert "regions" not in monitor.add(make_frame(1))


def test_live_recording_keeps_regions_and_reads_back_exactly(monkeypatch, isolated_recordings):
    # Only the recording is under test here; the viewer side (hub) is not.
    monkeypatch.setattr(HUB, "phone_frame", lambda *args: None)
    frames, _ = simulator_frames(2)
    frames[10] = dataclasses.replace(  # no face: the phone sends no patches or regions
        frames[10], face_found=False, landmarks=np.zeros((0, 3), np.float32), transform=None,
        patch_rgb=np.zeros((0, 3), np.float32), patch_clipped=np.zeros(0, np.float32),
        patch_count=np.zeros(0, np.uint32), region_rgb=np.zeros((0, 3), np.float32),
        region_clipped=np.zeros(0, np.float32), region_count=np.zeros(0, np.uint32))
    count = frames[20].region_count.copy()
    count[5] = 0  # one region off the picture
    rgb = frames[20].region_rgb.copy()
    rgb[5] = 0
    frames[20] = dataclasses.replace(frames[20], region_rgb=rgb, region_count=count)
    hello = {"type": "hello", "session": "p2s2", "patches": PATCH_IDS, "regions": REGION_IDS}

    client = TestClient(create_app())
    with client.websocket_connect("/ws/phone") as ws:
        ws.send_text(json.dumps(hello))
        assert ws.receive_json()["type"] == "welcome"
        for f in frames:
            ws.send_bytes(encode_frame(f))
        ws.send_text(json.dumps({"type": "ping", "t0": 1.0}))
        assert ws.receive_json()["type"] == "pong"

    (rec,) = list_recordings()
    assert rec.meta["protocol"] == 3
    assert rec.meta["regions"] == json.loads(REGIONS_FILE.read_text(encoding="utf-8"))
    assert rec.region_ids == REGION_IDS
    s = load_region_series(rec)
    assert s.landmarks is None  # only when asked
    assert s.region_ids == REGION_IDS
    n = len(frames)
    assert s.t_ms.shape == (n,) and s.rgb.shape == (n, R, 3) and s.count.shape == (n, R)
    assert s.clipped.shape == (n, R) and s.usable.shape == (n,)
    assert s.usable.tolist() == [i not in (10, 20) for i in range(n)]
    np.testing.assert_array_equal(s.t_ms, [f.timestamp_ms for f in frames])
    for i, f in enumerate(frames):
        if i == 10:
            assert np.isnan(s.rgb[i]).all() and np.isnan(s.clipped[i]).all() and not s.count[i].any()
            continue
        expected = f.region_rgb.astype(np.float64)
        if i == 20:
            expected[5] = np.nan  # not measured, rather than black
        np.testing.assert_array_equal(s.rgb[i], expected)
        np.testing.assert_array_equal(s.count[i], f.region_count)
    assert np.isnan(s.clipped[20, 5]) and s.clipped[21, 5] == 0

    s = load_region_series(rec, landmarks=True)
    assert s.landmarks.shape == (n, 478, 3) and s.landmarks.dtype == np.float32
    assert np.isnan(s.landmarks[10]).all()
    np.testing.assert_array_equal(s.landmarks[11], frames[11].landmarks)


def test_phase1_recording_has_no_region_series(make_frame, isolated_recordings):
    w = RecordingWriter(new_recording_dir(), {"protocol": 1, "patches": {"patches": [{"id": "forehead"}]}})
    for i in range(5):
        w.write_frame(v1_bytes(make_frame(i, patches=1)), i)
    w.close()
    rec = Recording(w.dir)
    assert rec.region_ids == [] and len(list(rec.frames())) == 5 and rec.undecodable == 0
    with pytest.raises(ValueError, match="before Phase 2"):
        load_region_series(rec)


# --- the simulator ----------------------------------------------------------------------

def lock_in(x, t_s, bpm=72.0):
    """How strongly, and how late, each column of x pulses at the heart rate.

    Divide by the 25-frame moving average (exactly one beat at 72 BPM and 30
    fps, so it holds no pulse: only the slow drift), then fit a sine and a
    cosine at the heart rate. Returns (amplitude as a fraction, delay in ms).
    """
    k = np.ones(25) / 25
    smooth = np.apply_along_axis(lambda c: np.convolve(c, k, mode="same"), 0, x)
    rel, t = (x / smooth - 1)[25:-25], t_s[25:-25]
    w = 2 * np.pi * bpm / 60
    design = np.column_stack([np.sin(w * t), np.cos(w * t), np.sin(2 * w * t), np.cos(2 * w * t), np.ones_like(t)])
    (a, b, *_), *_ = np.linalg.lstsq(design, rel, rcond=None)
    return np.hypot(a, b), -np.arctan2(b, a) / w * 1000


def test_simulator_sends_all_regions_with_realistic_pixel_counts():
    frames, face = simulator_frames(1)
    lm = canonical_landmarks()
    labels = label_image(lm, load_regions(), 720, 1280)
    assert face.region_ids == REGION_IDS
    np.testing.assert_array_equal(face.region_pixels, np.bincount(labels[labels >= 0], minlength=R))
    assert face.region_pixels.min() > 200
    f = decode_frame(encode_frame(frames[0]))
    assert f.region_rgb.shape == (R, 3) and f.patch_rgb.shape == (len(PATCH_IDS), 3)
    np.testing.assert_array_equal(f.region_count, face.region_pixels)
    assert len(encode_frame(frames[0])) == 64 + 478 * 12 + 64 + len(PATCH_IDS) * 20 + R * 20


def test_simulator_pulse_map_is_the_demo_pattern_on_the_patches_heartbeat():
    frames, face = simulator_frames(60, asymmetry=0.7)
    t_s = np.array([f.timestamp_ms for f in frames]) / 1000
    green_change = 0.004 * BLOOD[1] / BLOOD.mean()  # pulse 1.0 as a fraction of green
    amp, delay = lock_in(np.array([f.region_rgb[:, 1] for f in frames], np.float64), t_s)
    strength = amp / green_change
    assert np.corrcoef(strength, face.strength)[0, 1] > 0.98
    assert np.median(np.abs(strength / face.strength - 1)) < 0.05
    left = np.array([rid.startswith("L") for rid in face.region_ids])
    assert strength[left].sum() / strength[~left].sum() == pytest.approx(0.7, abs=0.03)
    # Timing: each region's pulse lags by its known delay...
    assert np.median(np.abs(delay - face.delay_ms)) < 5.0
    # ...measured from the very heartbeat the patches show (they have no delay).
    patch_amp, patch_delay = lock_in(np.array([f.patch_rgb[:, 1] for f in frames], np.float64), t_s)
    assert np.abs(patch_delay).max() < 4.0
    assert patch_amp[0] / green_change == pytest.approx(1.0, abs=0.05)  # forehead patch unchanged


def test_simulator_run_sends_v2_frames_and_says_which_regions(monkeypatch, capsys):
    """The real simulator loop, talking to a fake server instead of the network."""
    import websockets

    from pulsescape import simulate

    sent = []

    class FakeSocket:
        async def send(self, message):
            sent.append(message)

        async def _replies(self):
            yield json.dumps({"type": "welcome", "recording": "fake"})
            await asyncio.Event().wait()  # then nothing, until the simulator stops

        def __aiter__(self):
            return self._replies()

    class FakeConnect:
        def __init__(self, *args, **kwargs):
            pass

        async def __aenter__(self):
            return FakeSocket()

        async def __aexit__(self, *exc):
            return False

    monkeypatch.setattr(websockets, "connect", FakeConnect)
    monkeypatch.setattr(simulate, "load_cert_info", lambda: {"ca_root": "unused"})
    monkeypatch.setattr(simulate.ssl, "create_default_context", lambda **kwargs: None)
    asyncio.run(simulate.run(seconds=0.5, asymmetry=0.7))

    hello = json.loads(sent[0])
    assert hello["regions"] == REGION_IDS and hello["simulated_asymmetry"] == 0.7
    frames = [decode_frame(m) for m in sent if isinstance(m, bytes)]
    assert len(frames) == 15
    face = simulate.simulated_face(0.7)
    for f in frames:
        assert f.region_rgb.shape == (R, 3) and f.patch_rgb.shape == (len(PATCH_IDS), 3)
        np.testing.assert_array_equal(f.region_count, face.region_pixels)
    assert f"{R} regions with the demo pulse map (subject's left side x0.7)" in capsys.readouterr().out


def test_simulate_cli_passes_asymmetry(monkeypatch):
    seen = {}

    async def fake_run(**kwargs):
        seen.update(kwargs)
        return ""

    monkeypatch.setattr("pulsescape.simulate.run", fake_run)
    main(["simulate", "--asymmetry", "0.7", "--seconds", "1"])
    assert seen["asymmetry"] == 0.7 and seen["seconds"] == 1.0
    main(["simulate", "--seconds", "1"])
    assert seen["asymmetry"] == 1.0
