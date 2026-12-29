"""Shared test helpers: simulated phone frames and recordings with a known pulse."""

import dataclasses
import json

import numpy as np

from pulsescape.patches import PATCHES_FILE, load_patches
from pulsescape.protocol import VERSION, encode_frame
from pulsescape.recording.writer import RecordingWriter, new_recording_dir
from pulsescape.simulate import canonical_landmarks, colour_block, fake_frame, simulated_face
from pulsescape.synthetic import skin_colour

IDS = [p.id for p in load_patches()]
FPS = 30.0
SIM_HELLO = {
    "type": "hello",
    "protocol": VERSION,
    "session": "sim-test",
    "simulated": True,
    "simulated_bpm": 72.0,
    "userAgent": "pulsescape-simulator",
    "camera": {"width": 720, "height": 1280, "frameRate": 30},
    "video": {"width": 720, "height": 1280},
    "tracker": {"delegate": "none", "mediapipe": "-"},
    "rvfc": True,
    "patches": IDS,
}
CAMERA_REPORT = {
    "type": "camera_report",
    "attempts": [
        {"control": "whiteBalanceMode", "result": "locked"},
        {"control": "exposureMode", "result": "not lockable"},
    ],
    "after": {"backgroundBlur": False},
}


def synthetic_frames(seconds, bpm=72.0, bob_bpm=None, seed=0):
    """Frames like the simulator sends: known heart rate, ~1 ms timing wobble."""
    rng = np.random.default_rng(seed)
    n = int(seconds * FPS)
    t = np.arange(n) * 1000 / FPS + rng.normal(0, 1.0, n)
    bob = 0.016 if bob_bpm else 0.0
    rgb = np.stack([skin_colour(t, rng, bpm=bpm, bob_bpm=bob_bpm, bob=bob) for _ in IDS], axis=1)
    lm = canonical_landmarks()
    return [fake_frame(i, t[i], t[i] + 5.0, rgb[i], lm) for i in range(n)]


def simulator_frames(seconds, bpm=72.0, asymmetry=1.0, seed=0):
    """Frames exactly as `pulsescape simulate` makes them (patches and all skin
    regions, demo pulse map), without the network. Returns (frames, face):
    face.strength / face.delay_ms are the known answers."""
    face = simulated_face(asymmetry)
    rng = np.random.default_rng(seed)
    region_rng = np.random.default_rng([seed, 1])
    fps = int(FPS)
    frames = []
    for i0 in range(0, int(seconds * FPS), fps):
        t_block = (i0 + np.arange(fps)) * 1000 / FPS
        patch_block, region_block = colour_block(face, t_block, rng, region_rng, bpm=bpm)
        for k in range(fps):
            i = i0 + k
            t = i * 1000 / FPS + rng.normal(0, 1.0)
            frames.append(fake_frame(i, t, t + 5.0, patch_block[k], face.landmarks, FPS,
                                     region_rgb=region_block[k], region_count=face.region_pixels))
    return frames, face


def write_paced_recording(seconds, pause_after_s=None, pause_s=0.0):
    """A recording as the server writes it from a real phone: each frame arrives
    ~3 ms after capture, so the stored arrival times are spread out like a real
    session (frames sent through the test client all arrive at once)."""
    base_ns = 1_700_000_000 * 10**9
    meta = {
        "hello": SIM_HELLO,
        "patches": json.loads(PATCHES_FILE.read_text(encoding="utf-8")),
        "segments": [],
        "timing": {"duration_s": seconds + pause_s},
    }
    writer = RecordingWriter(new_recording_dir(), meta)
    writer.write_event(SIM_HELLO, base_ns)
    writer.write_event(CAMERA_REPORT, base_ns + 1)
    for i, f in enumerate(synthetic_frames(seconds)):
        if pause_after_s is not None and f.t_capture_ms > pause_after_s * 1000:
            f = dataclasses.replace(f, t_capture_ms=f.t_capture_ms + pause_s * 1000)
        t_ns = base_ns + int((f.t_capture_ms + 3.0) * 1e6)
        writer.write_frame(encode_frame(f), t_ns)
        if i % 60 == 0:
            writer.write_event({"type": "clock", "rtt_ms": 6.0, "offset_ms": 1000.0, "t_ms": f.t_send_ms}, t_ns + 1)
    writer.close()
    return writer.name
