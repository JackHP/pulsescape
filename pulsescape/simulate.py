"""A fake phone with a known heart rate.

    .venv\\Scripts\\python.exe -m pulsescape simulate --bpm 72
    .venv\\Scripts\\python.exe -m pulsescape simulate --bpm 72 --bob-bpm 90
    .venv\\Scripts\\python.exe -m pulsescape simulate --asymmetry 0.7

It connects to the server exactly like the phone page (same WebSocket, same
binary frames, same hello and clock sync), so the server, recording and
viewer can be tested without the iPhone, and the heart rate shown can be
checked against the one set here. Its sessions are recorded like any other
(marked "simulator").

Besides the 3 patches it sends every skin region (shared/regions.json) with
a known pulse map (synthetic.demo_pattern): forehead strongest, nose
weakest, and a made-up timing gradient (0 ms at the chin, 30 ms later at
the top of the forehead).
--asymmetry 0.7 makes the subject's left side pulse 70% as strongly, so the
map's symmetry check has something to find. Patches and regions share one
heartbeat (same rate, same moments).

--bob-bpm adds brightness bobbing at another rate (like a nodding head or a
flickering light). POS and CHROM should ignore it; GREEN gets fooled. Try
switching methods in the viewer while it runs.

--face <recording> uses YOUR face instead of the textbook one: the face-mesh
landmarks of a recorded session (its shape and its real head movements,
played forwards then backwards in a loop), with the simulated pulse on top.
Only the landmarks are reused, never the recorded colours, so the map shows
the known simulated pattern, as the real maths and confidence model see it
on your face (turn-aways and movement grey regions out as they would live).
Region sizes, and so their noise, are those of your face in that session.

--sweep-ms sets the made-up timing gradient: how much later the top of the
forehead pulses than the chin (default 30 ms). Real differences across a
face are small (tens of ms of an ~830 ms beat); try --sweep-ms 200 to see a
wave travel up the face in the viewer's slow-motion heartbeat.
"""

from __future__ import annotations

import asyncio
import json
import ssl
import time
import uuid
from dataclasses import dataclass
from pathlib import Path

import numpy as np

from . import config, protocol
from .certs import load_cert_info
from .facemesh import load_canonical_face
from .frame import MOTION_DTYPE, Frame
from .patches import load_patches
from .regions import label_image, load_regions
from .synthetic import demo_pattern, region_colours, skin_colour

PATCH_PULSE_SCALE = {"forehead": 1.0}  # other patches 0.85: cheeks often pulse a bit less here
WIDTH, HEIGHT = 720, 1280  # the simulated camera's portrait frames


def canonical_landmarks() -> np.ndarray:
    """478 landmarks (x, y in 0..1) placing the canonical face in a portrait frame."""
    v = load_canonical_face().vertices
    lo, hi = v[:, :2].min(axis=0), v[:, :2].max(axis=0)
    xy = (v[:, :2] - lo) / (hi - lo).max()
    pts = np.column_stack([0.5 + 0.62 * (xy[:, 0] - 0.5), 0.45 - 0.35 * (xy[:, 1] - 0.5), v[:, 2] / 100])
    irises = np.repeat(pts[[468 - 1]], 10, axis=0)  # 10 iris points the model has but the file lacks
    return np.vstack([pts, irises]).astype(np.float32)


@dataclass
class SimulatedFace:
    """The simulated phone's face: what it measures, and the known answers."""

    landmarks: np.ndarray  # (478, 3) as canonical_landmarks()
    patch_ids: list[str]
    patch_scale: list[float]  # each patch's pulse, relative to the forehead's
    region_ids: list[str]
    strength: np.ndarray  # (R,) known pulse strength per region (1.0 = a 0.4% pulse)
    delay_ms: np.ndarray  # (R,) known pulse delay per region
    region_pixels: np.ndarray  # (R,) uint32 pixels per region on this face at width x height
    face_frames: np.ndarray | None = None  # (M, 478, 3) a real face's landmarks to play, or None
    face_from: str | None = None  # the recording they came from
    width: int = WIDTH
    height: int = HEIGHT

    def landmarks_at(self, i: int) -> np.ndarray | None:
        """Frame i's real landmarks (forwards, then backwards, so the loop never jumps); None = canonical."""
        if self.face_frames is None:
            return None
        m = len(self.face_frames)
        if m == 1:
            return self.face_frames[0]
        k = i % (2 * (m - 1))
        return self.face_frames[k if k < m else 2 * (m - 1) - k]


MAX_SWEEP_MS = 400.0  # half a beat at 72 BPM: beyond that, "later" can't be told from "earlier"


def recorded_face(name: str) -> tuple[np.ndarray, int, int]:
    """The landmarks (M, 478, 3) of every frame with a face in a recording, and its frame size."""
    from .recording.reader import resolve

    rec = resolve(name)
    faces, size = [], None
    for f in rec.frames():
        lm = f.landmarks
        if f.face_found and lm is not None and len(lm) >= 478 and np.isfinite(lm).all():
            faces.append(np.asarray(lm[:478], np.float32))
            size = size or (f.width, f.height)
    if not faces:
        raise SystemExit(f"No face found in recording {rec.name}")
    return np.stack(faces), size[0], size[1]


def simulated_face(asymmetry: float = 1.0, sweep_ms: float | None = None,
                   face_from: str | None = None) -> SimulatedFace:
    """demo_pattern's pulse map (left side x asymmetry) on the canonical face, or on a recorded one.

    sweep_ms: the timing gradient's size, chin to forehead top (default: demo_pattern's 30 ms).
    face_from: a recording whose landmarks (your face, moving as it did) carry the simulated pulse.
    """
    patch_ids = [p.id for p in load_patches()]
    regions = load_regions()
    strength, delay_ms = demo_pattern(regions, asymmetry)
    if sweep_ms is not None:
        if not 0 <= sweep_ms <= MAX_SWEEP_MS:
            raise ValueError(f"sweep_ms must be 0-{MAX_SWEEP_MS:g} ms")
        delay_ms = sweep_ms * (delay_ms - delay_ms.min()) / (delay_ms.max() - delay_ms.min())
    face_frames, width, height = None, WIDTH, HEIGHT
    landmarks = canonical_landmarks()
    if face_from is not None:
        face_frames, width, height = recorded_face(face_from)
        landmarks = np.median(face_frames, axis=0)  # the face's typical pose, for the region sizes
    # Pixel counts as the phone would find them on this face: they set each
    # region's noise (fewer pixels averaged, noisier colour), as on the phone.
    labels = label_image(landmarks, regions, width, height)
    pixels = np.bincount(labels[labels >= 0], minlength=len(regions)).astype(np.uint32)
    return SimulatedFace(
        landmarks=landmarks,
        patch_ids=patch_ids,
        patch_scale=[PATCH_PULSE_SCALE.get(pid, 0.85) for pid in patch_ids],
        region_ids=[r.id for r in regions],
        strength=strength,
        delay_ms=delay_ms,
        region_pixels=pixels,
        face_frames=face_frames,
        face_from=face_from,
        width=width,
        height=height,
    )


def colour_block(
    face: SimulatedFace,
    t_ms: np.ndarray,
    rng: np.random.Generator,
    region_rng: np.random.Generator,
    bpm: float = 72.0,
    bob_bpm: float | None = None,
    bob: float = 0.016,
) -> tuple[np.ndarray, np.ndarray]:
    """Patch colours (n, P, 3) and region colours (n, R, 3) at the frame times t_ms.

    Both come from the same heartbeat: the same rate and the same times, so
    a region with no delay pulses exactly in step with the patches.
    """
    patches = np.stack(
        [skin_colour(t_ms, rng, bpm=bpm, pulse=0.004 * s, walk=0.0, bob_bpm=bob_bpm, bob=bob)
         for s in face.patch_scale],
        axis=1,
    )
    regions = region_colours(
        t_ms, region_rng, face.strength, face.delay_ms, face.region_pixels, bpm=bpm, bob_bpm=bob_bpm, bob=bob
    )
    return patches, regions


async def run(
    bpm: float = 72.0,
    seconds: float | None = None,
    host: str = "localhost",
    port: int = config.HTTPS_PORT,
    fps: float = 30.0,
    bob_bpm: float | None = None,
    bob: float = 0.016,
    seed: int = 0,
    asymmetry: float = 1.0,
    sweep_ms: float | None = None,
    face_from: str | None = None,
    shake_bpm: float | None = None,
) -> str:
    import websockets  # installed with uvicorn[standard]

    info = load_cert_info()
    if info is None:
        raise SystemExit(r"No certificate info; run  .venv\Scripts\python.exe -m pulsescape cert")
    ctx = ssl.create_default_context(cafile=str(Path(info["ca_root"]) / "rootCA.pem"))
    face = simulated_face(asymmetry, sweep_ms, face_from)
    rng = np.random.default_rng(seed)
    region_rng = np.random.default_rng([seed, 1])  # its own stream: the patch numbers stay as before
    start = time.perf_counter()

    def phone_ms() -> float:  # the simulated phone's performance.now()
        return (time.perf_counter() - start) * 1000

    hello = {
        "type": "hello",
        "protocol": protocol.VERSION,
        "session": uuid.uuid4().hex,
        "simulated": True,
        "simulated_bpm": bpm,
        "simulated_asymmetry": asymmetry,
        "simulated_sweep_ms": round(float(face.delay_ms.max() - face.delay_ms.min()), 1),
        "simulated_face": face.face_from or "canonical",
        "page": "simulator",
        "userAgent": "pulsescape-simulator",
        "camera": {"width": face.width, "height": face.height, "frameRate": fps},
        "video": {"width": face.width, "height": face.height},
        "tracker": {"delegate": "none", "mediapipe": "-"},
        "rvfc": True,
        "patches": face.patch_ids,
        "regions": face.region_ids,
        "motion": "on" if shake_bpm else "off",
    }
    recording = ""
    url = f"wss://{host}:{port}/ws/phone"
    async with websockets.connect(url, ssl=ctx, max_size=None) as ws:
        await ws.send(json.dumps(hello))

        async def receive():
            nonlocal recording
            async for text in ws:
                msg = json.loads(text)
                if msg.get("type") == "welcome":
                    recording = msg.get("recording", "")
                    bob_text = f", brightness bobbing at {bob_bpm:g} BPM" if bob_bpm else ""
                    sides = "symmetric" if asymmetry == 1 else f"subject's left side x{asymmetry:g}"
                    sweep = face.delay_ms.max() - face.delay_ms.min()
                    print(f"Simulating {bpm:g} BPM{bob_text}, {len(face.region_ids)} regions with the "
                          f"demo pulse map ({sides}) -> recording {recording}")
                    print(f"Timing: forehead top {sweep:g} ms later than the chin. Face: "
                          + (f"yours, moving as in {face.face_from} ({len(face.face_frames)} frames, "
                             f"median {int(np.median(face.region_pixels))} px per region)"
                             if face.face_from else "the canonical face"))
                    print(f"Viewer: https://localhost:{port}/viewer/   (Ctrl+C to stop)", flush=True)
                elif msg.get("type") == "pong":  # clock sync, exactly like the phone page
                    t2 = phone_ms()
                    await ws.send(json.dumps({
                        "type": "clock", "rtt_ms": t2 - msg["t0"],
                        "offset_ms": msg["t1"] - (msg["t0"] + t2) / 2, "t_ms": (msg["t0"] + t2) / 2,
                    }))

        receiver = asyncio.create_task(receive())
        try:
            i = 0
            patch_block = region_block = None
            while seconds is None or i < seconds * fps:
                if i % int(fps) == 0:  # make the next second of patch and region colours at once
                    t_block = (i + np.arange(int(fps))) * 1000 / fps
                    patch_block, region_block = colour_block(
                        face, t_block, rng, region_rng, bpm=bpm, bob_bpm=bob_bpm, bob=bob
                    )
                    await ws.send(json.dumps({"type": "ping", "t0": phone_ms()}))
                # A real camera captures at even intervals (+ ~1 ms wobble);
                # sending may be less even (Windows timers), which is fine.
                t_capture = i * 1000 / fps + rng.normal(0, 1.0)
                await asyncio.sleep(max(0.0, start + (i * 1000 / fps) / 1000 - time.perf_counter()))
                k = i % int(fps)
                real = face.landmarks_at(i)
                frame = fake_frame(
                    i, t_capture, phone_ms(), patch_block[k], face.landmarks if real is None else real, fps,
                    region_rgb=region_block[k], region_count=face.region_pixels,
                    sway=real is None, width=face.width, height=face.height,
                )
                if shake_bpm:
                    frame.motion = fake_motion(i, fps, shake_bpm)
                await ws.send(protocol.encode_frame(frame))
                i += 1
        finally:
            receiver.cancel()
    return recording


def fake_motion(i: int, fps: float, shake_bpm: float, size_dps: float = 0.5) -> np.ndarray:
    """The motion-sensor samples a phone would send with frame i: two per frame (60 a second at
    30 fps), from a hand trembling at shake_bpm: the phone tilts up and down by size_dps
    degrees per second at most. (Only the sensors are simulated: the picture doesn't shake.)"""
    m = np.zeros(2, MOTION_DTYPE)
    t = (i + np.array([0.0, 0.5])) / fps
    m["t_ms"] = 1000 * t
    m["age_ms"] = 2.0
    m["rot"][:, 0] = size_dps * np.sin(2 * np.pi * shake_bpm / 60 * t)  # about the x axis: tilt
    m["acc_g"] = [0.0, -9.81, 0.0]
    m["acc"] = 0.0
    return m


def fake_frame(
    i: int,
    t_capture_ms: float,
    t_send_ms: float,
    patch_rgb: np.ndarray,
    landmarks: np.ndarray,
    fps: float = 30.0,
    *,
    region_rgb: np.ndarray | None = None,
    region_count: np.ndarray | None = None,
    sway: bool = True,
    width: int = WIDTH,
    height: int = HEIGHT,
) -> Frame:
    """One phone frame: these patch (and region) colours, a face that sways gently side to side
    (sway=False: the landmarks as given, e.g. a real recorded face that moves by itself).

    Without region_rgb the frame carries no regions, like a phone page opened with ?regions=0.
    """
    lm = np.array(landmarks, np.float32)
    if sway:
        lm[:, 0] += 0.004 * np.sin(2 * np.pi * 0.2 * i / fps)
    p = len(patch_rgb)
    region_rgb = np.zeros((0, 3), np.float32) if region_rgb is None else np.asarray(region_rgb, np.float32)
    r = len(region_rgb)
    return Frame(
        frame_index=i, presented_frames=i + 1, t_callback_ms=t_capture_ms + 2.0,
        t_capture_ms=t_capture_ms, t_media_ms=float("nan"), t_send_ms=t_send_ms,
        processing_ms=12.0, width=width, height=height, face_found=True,
        landmarks=lm, transform=np.eye(4, dtype=np.float32).ravel(),
        patch_rgb=np.asarray(patch_rgb, np.float32),
        patch_clipped=np.zeros(p, np.float32),
        patch_count=np.array([5000] + [4800] * (p - 1), np.uint32),
        region_rgb=region_rgb,
        region_clipped=np.zeros(r, np.float32),
        region_count=(np.full(r, 1000, np.uint32) if region_count is None
                      else np.asarray(region_count, np.uint32)),
    )
