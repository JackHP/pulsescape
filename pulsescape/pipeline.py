"""Live signal pipeline: the latest seconds of patch colours -> pulse and heart rate.

The offline analysis (signal/analyze.py) works on a whole recording. Live,
we keep only the last BUFFER_S seconds of frames and, a few times a second,
run the same steps on them:

  buffer -> even 30 Hz grid -> POS / CHROM / GREEN -> band-pass
         -> heart rate + SNR from the newest 10 s -> results for the viewer

Using a 20 s buffer but measuring on the newest 10 s keeps the filter's
start-up wobble (at the buffer's old end) out of the measurement; that's why
the first estimate waits for 12 s of data, not 10.

A heart rate is only given when the data supports one. No estimate when:
  - the face has been gone for over a second ("face_lost");
  - too much of the newest 10 s is missing ("gaps");
  - a sudden brightness or colour jump happened in the newest 10 s ("jump"):
    a step rings through the band-pass filter and can look like a heartbeat;
  - there is no real signal at all ("no_signal"): e.g. perfectly still
    colours, where the "peak" would just be the bottom of the band.

Bad input is refused at the door: frames with non-finite colours count as
"no face"; repeated or out-of-order timestamps are ignored (so they can't
make old data look fresh); a big jump backwards means the phone's clock
restarted, and the buffer starts again.

Thread safety: frames are added on the server's main loop; the maths runs
in a worker thread on a snapshot (a copy), so the two never touch the same
arrays at once.
"""

from __future__ import annotations

import math
from collections import deque
from dataclasses import dataclass

import numpy as np

from .frame import Frame
from .signal.analyze import FACE
from .signal.artifacts import brightness_jumps
from .signal.filters import bandpass
from .signal.heart_rate import MIN_VALID_FRACTION, WINDOW_S, peak_and_snr
from .signal.methods import METHODS
from .signal.pool import pool_face
from .signal.resample import DEFAULT_FS, resample_uniform

BUFFER_S = 20.0
MAX_FRAMES = int(BUFFER_S * 120)  # a hard cap too (the camera gives 30 fps; 120 leaves plenty of room)
MIN_SECONDS = WINDOW_S + 2.0  # a full 10 s window + 2 s for the filter to settle
WAVE_S = 10.0  # seconds of waveform sent to the viewer
MAX_FACE_LOST_S = 1.0  # face missing for longer than this: no live estimate
CLOCK_RESET_MS = 1000.0  # timestamps going back further than this: the phone's clock restarted
# Smallest pulse signal worth measuring: 0.001% of the skin's brightness
# (RMS). Real pulses are 0.1-0.5%; this only catches "nothing there at all",
# where the maths would otherwise pick a peak out of rounding noise.
MIN_PULSE_RMS = 1e-5


@dataclass
class Snapshot:
    patch_ids: list[str]
    t_ms: np.ndarray
    rgb: np.ndarray  # (N, P, 3)
    count: np.ndarray  # (N, P)
    usable: np.ndarray  # (N,)


class LivePipeline:
    def __init__(self, patch_ids: list[str]):
        self.patch_ids = list(patch_ids)
        self._frames: deque = deque(maxlen=MAX_FRAMES)
        self._last_t: float | None = None
        self.last_frame_at: float | None = None  # hub's clock when a frame was last accepted

    def add(self, frame: Frame) -> bool:
        """Add a frame. False if it was ignored (bad, repeated or out-of-order timestamp)."""
        t = float(frame.timestamp_ms)
        if not math.isfinite(t):
            return False
        if self._last_t is not None and t <= self._last_t:
            if t < self._last_t - CLOCK_RESET_MS:
                self._frames.clear()  # clock restarted: old and new times can't be lined up
            else:
                return False  # the same frame again, or out of order
        p = len(self.patch_ids)
        rgb = frame.patch_rgb
        usable = bool(
            frame.face_found
            and rgb.shape == (p, 3)
            and np.isfinite(rgb).all()
            and (rgb > 0).all()
            and (frame.patch_count > 0).all()
        )
        if not usable:
            rgb = np.full((p, 3), np.nan, np.float32)
        count = frame.patch_count if usable else np.zeros(p, np.uint32)
        self._frames.append((t, rgb, count, usable))
        self._last_t = t
        while self._frames and t - self._frames[0][0] > BUFFER_S * 1000:
            self._frames.popleft()
        return True

    def new_picture(self) -> None:
        """The camera was switched: the frames kept are of the old picture (often another face). Forget them."""
        self._frames.clear()  # (the last frame's time is kept: the clock goes on)

    def snapshot(self) -> Snapshot:
        frames = list(self._frames)
        p = len(self.patch_ids)
        if not frames:
            return Snapshot(self.patch_ids, np.zeros(0), np.zeros((0, p, 3)), np.zeros((0, p)), np.zeros(0, bool))
        t, rgb, count, usable = zip(*frames)
        return Snapshot(
            self.patch_ids, np.array(t), np.array(rgb, np.float64), np.array(count), np.array(usable)
        )


def compute(snap: Snapshot, method: str = "pos", fs: float = DEFAULT_FS) -> dict:
    """Heart rate, SNR and waveform for each patch and the whole face (runs in a worker thread)."""
    ok = snap.usable
    face_fraction = float(ok.mean()) if ok.size else 0.0
    have_s = (snap.t_ms[ok][-1] - snap.t_ms[ok][0]) / 1000 if ok.sum() > 1 else 0.0
    base = {"type": "results", "method": method, "fs": fs, "face_fraction": round(face_fraction, 3)}
    if have_s < MIN_SECONDS or ok.sum() < fs * MIN_SECONDS:
        return {**base, "status": "warming_up", "seconds": round(have_s, 1), "needed": MIN_SECONDS}

    p = len(snap.patch_ids)
    face = pool_face(snap.rgb[ok], snap.count[ok])  # whole face (see signal/pool.py)
    stacked = np.concatenate([snap.rgb[ok], face[:, None, :]], axis=1)
    names = [*snap.patch_ids, FACE]
    t_s, grid, valid = resample_uniform(snap.t_ms[ok], stacked, fs)

    measure = min(len(t_s), int(round(WINDOW_S * fs)))
    wave_n = min(len(t_s), int(round(WAVE_S * fs)))
    # Only frames with a face reach the maths, so without this check the
    # "newest 10 s" would quietly become "the last 10 s before the face left"
    # and an old number would look live.
    face_lost_s = (snap.t_ms[-1] - snap.t_ms[ok][-1]) / 1000
    face_now = face_lost_s <= MAX_FACE_LOST_S
    gaps_ok = valid[-measure:].mean() >= MIN_VALID_FRACTION
    common, patch_jumps = brightness_jumps(grid[-measure:, :p, :])
    jumped = [bool(common.any() or patch_jumps[:, k].any()) for k in range(p)]
    jumped.append(bool(common.any() or patch_jumps.any()))  # the face pools every patch

    series, compare = {}, {}
    for m, extract in METHODS.items():
        for k, name in enumerate(names):
            pulse = bandpass(extract(grid[:, k, :], fs), fs)
            recent = pulse[-measure:]
            bpm = snr = None
            if face_now and gaps_ok and not jumped[k] and _has_signal(recent):
                bpm, snr = peak_and_snr(recent, fs)
                if not np.isfinite(snr):
                    bpm = snr = None  # no noise at all: not a real measurement
            if name == FACE:
                compare[m] = {"bpm": _round(bpm, 1), "snr_db": _round(snr, 1)}
            if m == method:
                last = snap.usable.nonzero()[0]
                wave = np.nan_to_num(pulse[-wave_n:] * 100, nan=0.0, posinf=0.0, neginf=0.0)
                series[name] = {
                    "bpm": _round(bpm, 1),
                    "snr_db": _round(snr, 1),
                    # Pulse wave in percent of the patch's brightness.
                    "wave": np.round(wave, 4).tolist(),
                    "pixels": int(snap.count[last[-1], k]) if name != FACE else int(snap.count[last[-1]].sum()),
                }

    if not face_now:
        problem = "face_lost"
    elif not gaps_ok:
        problem = "gaps"
    elif jumped[-1]:
        problem = "jump"
    elif series[FACE]["bpm"] is None:
        problem = "no_signal"
    else:
        problem = None
    return {
        **base,
        "status": "ok",
        "seconds": round(have_s, 1),
        "series": series,
        "compare": compare,
        "common_jumps_recent": int(common.sum()),
        "valid": problem is None,
        "problem": problem,
        "face_lost_s": round(float(face_lost_s), 1),
    }


def _has_signal(x: np.ndarray) -> bool:
    return bool(np.isfinite(x).all() and np.sqrt(np.mean(x**2)) >= MIN_PULSE_RMS)


def _round(x: float | None, digits: int) -> float | None:
    if x is None or not np.isfinite(x):
        return None
    return round(float(x), digits)
