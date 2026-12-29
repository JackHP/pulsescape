"""Run the whole signal chain on a recording.

For each patch, and for the whole face (the patches combined with fixed
weights, see pool.py), this produces a pulse wave and a heart rate every second:

  frames -> keep frames with a face -> even 30 Hz grid -> method (POS...)
         -> band-pass 0.7-4 Hz -> 10 s sliding spectrum -> BPM + SNR

Results are estimates from an experimental setup, not measurements to rely
on for health decisions.
"""

from __future__ import annotations

from dataclasses import dataclass, field

import numpy as np

from ..recording.reader import Recording
from .artifacts import brightness_jumps
from .filters import bandpass
from .heart_rate import HeartRateTrack, heart_rate_track
from .methods import METHODS
from .pool import pool_face
from .resample import DEFAULT_FS, resample_uniform

FACE = "face"  # name of the pooled whole-face series


@dataclass
class PatchSeries:
    """Patch colours over time, read from a recording (small: no landmarks)."""

    patch_ids: list[str]
    t_ms: np.ndarray  # (N,) phone capture times
    rgb: np.ndarray  # (N, P, 3)
    count: np.ndarray  # (N, P) pixels averaged
    usable: np.ndarray  # (N,) face found and every patch has pixels


def load_patch_series(rec: Recording) -> PatchSeries:
    ids = rec.patch_ids
    t, rgb, count, usable = [], [], [], []
    for f in rec.frames():
        has = f.face_found and f.patch_rgb.shape[0] == len(ids)
        t.append(f.timestamp_ms)
        rgb.append(f.patch_rgb if has else np.full((len(ids), 3), np.nan, np.float32))
        count.append(f.patch_count if has else np.zeros(len(ids), np.uint32))
        usable.append(bool(has and (f.patch_count > 0).all()))
    return PatchSeries(ids, np.array(t), np.array(rgb, dtype=np.float64), np.array(count), np.array(usable))


@dataclass
class Analysis:
    recording: str
    method: str
    fs: float
    t_s: np.ndarray  # even grid, seconds from first usable frame
    valid: np.ndarray  # grid points not inside gaps
    pulse: dict[str, np.ndarray] = field(default_factory=dict)  # band-passed pulse wave per series
    tracks: dict[str, HeartRateTrack] = field(default_factory=dict)
    common_jumps_s: np.ndarray = field(default_factory=lambda: np.zeros(0))
    patch_jumps: dict[str, int] = field(default_factory=dict)

    def summary(self) -> dict:
        return {name: track.summary() for name, track in self.tracks.items()}


def analyze_series(series: PatchSeries, method: str = "pos", fs: float = DEFAULT_FS, name: str = "") -> Analysis:
    if method not in METHODS:
        raise ValueError(f"unknown method {method!r}; choose from {', '.join(METHODS)}")
    ok = series.usable
    if ok.sum() < fs * 10:
        raise ValueError(f"only {int(ok.sum())} usable frames; need at least 10 s with a face")

    # Whole face: the patches combined with fixed weights (see signal/pool.py).
    face = pool_face(series.rgb[ok], series.count[ok])
    stacked = np.concatenate([series.rgb[ok], face[:, None, :]], axis=1)  # (N, P+1, 3)
    names = [*series.patch_ids, FACE]

    t_s, grid, valid = resample_uniform(series.t_ms[ok], stacked, fs)
    result = Analysis(name, method, fs, t_s, valid)

    common, patch = brightness_jumps(grid[:, : len(series.patch_ids), :])
    result.common_jumps_s = t_s[common]
    result.patch_jumps = {pid: int(patch[:, k].sum()) for k, pid in enumerate(series.patch_ids)}

    extract = METHODS[method]
    for k, series_name in enumerate(names):
        pulse = bandpass(extract(grid[:, k, :], fs), fs)
        result.pulse[series_name] = pulse
        result.tracks[series_name] = heart_rate_track(pulse, fs, valid)
    return result


def analyze_recording(rec: Recording, method: str = "pos", fs: float = DEFAULT_FS) -> Analysis:
    return analyze_series(load_patch_series(rec), method, fs, name=rec.name)


def format_analysis(results: list[Analysis]) -> list[str]:
    """Console report: one table per method, then the face BPM over time."""
    lines = []
    first = results[0]
    duration = first.t_s[-1] if len(first.t_s) else 0
    lines.append(
        f"{first.recording}: {duration:.0f} s analysed at {first.fs:g} Hz "
        "(estimated heart rate; experimental, not a medical measurement)"
    )
    for a in results:
        lines.append(f"\n{a.method.upper():<6} {'series':<13}{'median BPM':>11}{'spread':>8}{'SNR dB':>8}{'windows':>9}")
        for name, track in a.tracks.items():
            s = track.summary()
            if s.get("valid"):
                lines.append(
                    f"       {name:<13}{s['bpm_median']:>11.1f}{s['bpm_iqr']:>8.1f}{s['snr_db_median']:>8.1f}"
                    f"{s['valid']:>5}/{s['windows']}"
                )
            else:
                lines.append(f"       {name:<13}{'-':>11}{'':>8}{'':>8}{0:>5}/{s['windows']}")
    face = first.tracks[FACE]
    steps = [
        f"{t:4.0f}s {b:5.1f}" if np.isfinite(b) else f"{t:4.0f}s   -  "
        for t, b in zip(face.t_s[::5], face.bpm[::5])
    ]
    lines.append(f"\nface BPM over time ({first.method.upper()}, every 5 s):")
    for i in range(0, len(steps), 6):
        lines.append("  " + " | ".join(steps[i:i + 6]))
    jumps = first.common_jumps_s
    lines.append(
        f"\nbrightness jumps common to all patches (exposure/lighting): {len(jumps)}"
        + (f" at {', '.join(f'{t:.1f}s' for t in jumps[:10])}" if len(jumps) else "")
    )
    lines.append(
        "sharp single-patch changes (movement/occlusion): "
        + ", ".join(f"{k} {v}" for k, v in first.patch_jumps.items())
    )
    lines.append("spread = middle 50% range of the per-second BPM; SNR > 0 dB means more pulse than noise")
    return lines
