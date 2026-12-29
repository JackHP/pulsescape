"""Confidence per region: 0 (don't show) .. 1 (trust it), with plain-word reasons.

A region's pulse measurement can go wrong in a few distinct ways. Each one
gives a factor between 0 and 1, and the confidence is their product (any
single serious problem is enough to grey a region out):

  follows   How clearly the region follows the heartbeat: its pulse
            amplitude divided by its own measured noise (the "z" from the
            lock-in in signal/maps.py). This one number already combines
            the correlation with the heartbeat and the uncertainty: a region
            whose colour moves in step with the heartbeat, well above its
            noise, has a big z. A region with no pulse at all has z around
            1.25 on average; pure chance takes it above 4 only about 1 time
            in 3,000 (z then follows a "Rayleigh" distribution: chance of
            exceeding x is exp(-x^2/2)). A ~500-pixel region pulsing half as
            strongly as a typical forehead gives z around 7 over 30 s. So the
            factor is 0 up to z = 2.5, 1 from z = 5.5, and crosses 0.5 at 4.
  in step   Real skin pulses within a fraction of a beat of the rest of the
            face. A region "pulsing" in antiphase (a third of a beat or more
            off) is more likely shine or movement than blood: factor 1 up to
            60 degrees of a beat, 0 from 120 degrees.
  pixels    Very few pixels means the region is mostly hidden or at the
            face's edge in this frame (noise itself is already in z).
  facing    Turned away from the camera (seen edge-on: little skin, more
            shine and background). On a face looking at the camera every
            region has cos >= 0.4.
  moving    The face moved a lot during the window: regions slide over the
            skin and pick up shading changes.
  clipped   Pixels too bright or too dark to show colour changes.

The thresholds for pixels, motion and clipping are first guesses to be
checked on real recordings; the "follows" thresholds come from the noise
statistics above and are checked by tests on synthetic data (pure noise
always below 0.5; a ~500-pixel region pulsing half as strongly as the
forehead, over 30 s, well above).
"""

from __future__ import annotations

from dataclasses import dataclass

import numpy as np

SHOW_THRESHOLD = 0.5  # the viewer greys out regions below this

FOLLOW_Z = (2.5, 5.5)  # amplitude / noise: no confidence at or below 2.5, full at 5.5 or more
STEP_DEG = (60.0, 120.0)  # phase difference from the reference: full up to 60 deg, none from 120
PIXELS = (50.0, 150.0)  # none at 50 px or fewer, full from 150
FACING = (0.10, 0.35)  # cos of the angle to the camera: none at 0.10 (84 deg), full from 0.35 (70 deg)
MOTION_PX = (1.5, 5.0)  # mean face movement per frame: full up to 1.5 px, none from 5 px
CLIPPED = (0.02, 0.20)  # fraction of clipped pixels: full up to 2%, none from 20%
SWING = (4.0, 8.0)  # colour swing vs the calm regions (maps.colour_swing): full up to 4x, none from 8x

NO_HEARTBEAT = "no heartbeat found"
REASONS = {
    "follows": "doesn't follow the heartbeat",
    "step": "out of step with the heartbeat",
    "pixels": "few pixels",
    "facing": "turned away",
    "motion": "moving",
    "clipped": "clipped",
    "swing": "colour disturbed (moving, talking or covered?)",
}


@dataclass
class RegionScores:
    confidence: np.ndarray  # (R,) 0..1
    quality: np.ndarray  # (R,) 0..1: everything except "follows" and "in step" (can it be measured at all?)
    reasons: list[list[str]]  # per region, worst first; empty when nothing limits it


def _ramp(x: np.ndarray, zero_at: float, one_at: float) -> np.ndarray:
    """0 at `zero_at`, 1 at `one_at`, a straight line between (works either way round)."""
    return np.clip((np.asarray(x, dtype=np.float64) - zero_at) / (one_at - zero_at), 0.0, 1.0)


def score_regions(
    follow_z: np.ndarray | None,
    phase_rad: np.ndarray | None,
    pixels: np.ndarray,
    *,
    facing: np.ndarray | None = None,
    motion: float | None = None,
    clipped: np.ndarray | None = None,
    swing: np.ndarray | None = None,
    heartbeat: bool = True,
) -> RegionScores:
    """Confidence and reasons for R regions.

    follow_z: (R,) pulse amplitude / its noise (NaN or None: unknown).
    phase_rad: (R,) phase of the region's pulse relative to the reference (NaN: unknown).
    pixels: (R,) typical pixel count. facing: (R,) mean cos to the camera.
    motion: mean face movement in px per frame. clipped: (R,) mean clipped fraction.
    swing: (R,) how much each region's colour swings vs the calm ones (1 = calm).
    heartbeat: False when the whole face shows no clear heartbeat; then
    nothing can follow it and every confidence is 0.
    """
    px = np.asarray(pixels, dtype=np.float64)
    r = len(px)
    ones = np.ones(r)
    factors = {}
    if heartbeat and follow_z is not None:
        z = np.nan_to_num(np.asarray(follow_z, dtype=np.float64), nan=0.0)
        factors["follows"] = _ramp(z, *FOLLOW_Z)
    else:
        factors["follows"] = np.zeros(r)
    if heartbeat and phase_rad is not None:
        deg = np.degrees(np.abs(np.asarray(phase_rad, dtype=np.float64)))
        factors["step"] = np.where(np.isfinite(deg), 1.0 - _ramp(np.nan_to_num(deg), *STEP_DEG), 1.0)
    else:
        factors["step"] = ones
    factors["pixels"] = _ramp(px, *PIXELS)
    factors["facing"] = ones if facing is None else _ramp(np.nan_to_num(facing, nan=0.0), *FACING)
    m = motion if motion is not None and np.isfinite(motion) else 0.0
    factors["motion"] = ones * (1.0 - float(_ramp(m, *MOTION_PX)))
    factors["clipped"] = ones if clipped is None else 1.0 - _ramp(np.nan_to_num(clipped, nan=0.0), *CLIPPED)
    factors["swing"] = ones if swing is None else 1.0 - _ramp(np.nan_to_num(swing, nan=0.0), *SWING)

    quality = factors["pixels"] * factors["facing"] * factors["motion"] * factors["clipped"] * factors["swing"]
    confidence = factors["follows"] * factors["step"] * quality

    reasons = []
    for k in range(r):
        if not heartbeat:
            mine = [NO_HEARTBEAT]
            others = {n: f[k] for n, f in factors.items() if n not in ("follows", "step")}
        else:
            mine = []
            others = {n: f[k] for n, f in factors.items()}
        # Name every factor that on its own halves the confidence or worse;
        # if the region is greyed out by several smaller problems together,
        # name those (worst first) so a greyed region always says why.
        limiting = sorted((v, n) for n, v in others.items() if v < 0.5)
        if not limiting and heartbeat and confidence[k] < SHOW_THRESHOLD:
            limiting = sorted((v, n) for n, v in others.items() if v < 0.9)
        mine += [REASONS[n] for _, n in limiting]
        reasons.append(mine)
    return RegionScores(confidence, quality, reasons)
