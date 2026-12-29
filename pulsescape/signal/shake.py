"""The phone's own shake, from its motion sensors (recorded since protocol version 3).

Why it matters: a hand-held, zoomed-in camera moves the face in the picture
far more than a heartbeat changes its colour, and a hand holding a phone
trembles with its owner's own heartbeat. So before trusting a heart rate
read from a hand-held recording we want to know: how much did the phone
shake, and at what rhythm? If the "pulse" found in the face has the same
rhythm as the shake, it is probably the shake.

This module only describes the shake. Using it to clean the colour signals was
tried and gained nothing: the picture itself already shows the movement.
"""

from __future__ import annotations

from dataclasses import dataclass

import numpy as np

from .filters import HR_HIGH_HZ, HR_LOW_HZ, bandpass

SENSOR_FS = 60.0  # the even grid the samples are put on (browsers deliver about 60 a second)
MIN_SECONDS = 10.0  # less than this can't show a rhythm
# The order the phone sends them in (the browser's alpha, beta, gamma). Measured on the
# iPhone, not taken from the documentation, which says otherwise: see protocol.py.
AXES = ("x (tilt up/down)", "y (turn left/right)", "z (twist, like turning a dial)")


@dataclass
class MotionSeries:
    """Every motion-sensor sample of a recording, in time order."""

    t_ms: np.ndarray  # (M,) phone clock, the same clock as the frames' times
    rot: np.ndarray  # (M, 3) turning rate, degrees per second, about the phone's x, y, z axes
    acc_g: np.ndarray  # (M, 3) acceleration including gravity, m/s^2, along x, y, z
    acc: np.ndarray  # (M, 3) acceleration with gravity taken out by the phone (NaN if not given)
    age_ms: np.ndarray  # (M,) delay between the browser stamping a sample and the page receiving it

    def __len__(self) -> int:
        return len(self.t_ms)


def collect(frames) -> MotionSeries:
    """Gather the samples carried by a sequence of Frames (they arrive a few per frame)."""
    parts = [f.motion for f in frames if len(f.motion)]
    if not parts:
        empty3 = np.zeros((0, 3))
        return MotionSeries(np.zeros(0), empty3, empty3, empty3, np.zeros(0))
    m = np.concatenate(parts)
    order = np.argsort(m["t_ms"], kind="stable")
    m = m[order]
    keep = np.concatenate([[True], np.diff(m["t_ms"]) > 0])  # a re-sent frame must not count twice
    m = m[keep]
    return MotionSeries(m["t_ms"].astype(np.float64), m["rot"].astype(np.float64), m["acc_g"].astype(np.float64),
                        m["acc"].astype(np.float64), m["age_ms"].astype(np.float64))


def even_grid(series: MotionSeries, fs: float = SENSOR_FS) -> tuple[np.ndarray, np.ndarray]:
    """Turning rate on evenly spaced times (straight lines between samples). Returns (t_s, rot)."""
    t = (series.t_ms - series.t_ms[0]) / 1000.0
    grid = np.arange(0.0, t[-1], 1.0 / fs)
    rot = np.column_stack([np.interp(grid, t, np.nan_to_num(series.rot[:, k])) for k in range(3)])
    return grid, rot


def summarise(series: MotionSeries) -> dict:
    """How much the phone shook and at what rhythm, in numbers a person can read.

    rate_hz           samples per second actually received
    turning_dps       typical turning speed (root mean square), degrees per second, per axis
    heart_band_dps    the same, counting only wobble at heartbeat speeds (42-240 a minute)
    rhythm_bpm        the strongest rhythm of the shake at heartbeat speeds, per minute
    rhythm_share      how much of the heart-band shake sits within 6 a minute of that rhythm
                      (0..1): near 1 = one steady rhythm, small = no particular rhythm
    """
    n = len(series)
    out = {"samples": n}
    if n < 2:
        return out
    seconds = (series.t_ms[-1] - series.t_ms[0]) / 1000.0
    out["seconds"] = round(seconds, 1)
    out["rate_hz"] = round((n - 1) / seconds, 1) if seconds > 0 else None
    gaps = np.diff(series.t_ms)
    out["longest_gap_ms"] = round(float(gaps.max()), 1)
    out["age_ms"] = round(float(np.nanmedian(series.age_ms)), 1) if np.isfinite(series.age_ms).any() else None
    if seconds < MIN_SECONDS:
        return out
    t, rot = even_grid(series)
    rot = rot - rot.mean(axis=0)
    out["turning_dps"] = [round(float(v), 3) for v in rot.std(axis=0)]
    # Keep only the wobble at heartbeat speeds, as the pulse maths does with the colour signals.
    band = bandpass(rot, SENSOR_FS, HR_LOW_HZ, HR_HIGH_HZ)
    out["heart_band_dps"] = [round(float(v), 3) for v in band.std(axis=0)]
    # The spectrum: how much wobble there is at each speed. All three axes are
    # added up, since a hand's tremor doesn't keep to one axis.
    window = np.hanning(len(band))[:, None]
    spectrum = (np.abs(np.fft.rfft(band * window, axis=0)) ** 2).sum(axis=1)
    hz = np.fft.rfftfreq(len(band), 1.0 / SENSOR_FS)
    in_band = (hz >= HR_LOW_HZ) & (hz <= HR_HIGH_HZ)
    if spectrum[in_band].sum() > 0:
        peak_hz = hz[in_band][np.argmax(spectrum[in_band])]
        near = in_band & (np.abs(hz - peak_hz) <= 0.1)  # within 6 a minute
        out["rhythm_bpm"] = round(float(60 * peak_hz), 1)
        out["rhythm_share"] = round(float(spectrum[near].sum() / spectrum[in_band].sum()), 2)
    return out


def format_summary(s: dict, heart_bpm: float | None = None) -> list[str]:
    """Console lines for `pulsescape analyze`. heart_bpm: the heart rate found in the face, if any."""
    if not s.get("samples"):
        return ["Phone motion sensors: none recorded (older recording, sensors not allowed, or ?motion=0)."]
    lines = [
        f"Phone motion sensors: {s['samples']} samples over {s.get('seconds', 0):.0f} s"
        + (f" = {s['rate_hz']:.0f} a second" if s.get("rate_hz") else "")
        + (f"; longest gap {s['longest_gap_ms']:.0f} ms" if "longest_gap_ms" in s else "")
        + (f"; typically {s['age_ms']:.0f} ms old on arrival" if s.get("age_ms") is not None else "")
    ]
    if "turning_dps" not in s:
        lines.append(f"  (too short to describe the shake: needs {MIN_SECONDS:.0f} s)")
        return lines
    whole = float(np.sqrt(np.sum(np.square(s["turning_dps"]))))
    band = float(np.sqrt(np.sum(np.square(s["heart_band_dps"]))))
    lines.append(f"  The phone turned at {whole:.2f} degrees a second on average; {band:.2f} of that at heartbeat speeds.")
    if "rhythm_bpm" in s:
        steady = "one steady rhythm" if s["rhythm_share"] >= 0.5 else "some rhythm" if s["rhythm_share"] >= 0.25 else "no particular rhythm"
        lines.append(f"  Strongest shake rhythm: {s['rhythm_bpm']:.0f} a minute "
                     f"({100 * s['rhythm_share']:.0f}% of the heart-band shake is within 6 of it: {steady}).")
        if heart_bpm is not None and s["rhythm_share"] >= 0.25 and abs(heart_bpm - s["rhythm_bpm"]) <= 6:
            lines.append(f"  WARNING: the heart rate read from the face ({heart_bpm:.0f}) matches the shake's rhythm: "
                         "it may be the camera's shake (the holder's own heartbeat?), not the subject's pulse.")
    return lines
