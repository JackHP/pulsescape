"""Synthetic skin colour with a known pulse, for tests and the phone simulator.

It imitates what a skin patch's average colour does over time:
  - skin colour (R, G, B around 180, 120, 100);
  - the pulse: a small change (default 0.4%) with blood's colour signature,
    i.e. green changes most (Wang et al., 2017), with a harmonic so the
    wave isn't a pure sine;
  - sensor noise left after averaging thousands of pixels (~0.15 levels);
  - slow auto-exposure drift (all colours together, ~8%);
  - optional "head bob": brightness going up and down at another rate,
    the kind of disturbance POS and CHROM are designed to ignore.
"""

from __future__ import annotations

import numpy as np

SKIN = np.array([180.0, 120.0, 100.0])
BLOOD = np.array([0.33, 0.77, 0.53])  # relative change in R, G, B per unit of pulse


def skin_colour(
    t_ms: np.ndarray,
    rng: np.random.Generator,
    bpm: float = 72.0,
    pulse: float = 0.004,
    noise: float = 0.15,
    drift: float = 0.08,
    walk: float = 2e-4,
    bob_bpm: float | None = None,
    bob: float = 0.0,
) -> np.ndarray:
    """Colour (N, 3) of one patch at times t_ms."""
    t = np.asarray(t_ms, dtype=np.float64) / 1000
    phase = 2 * np.pi * bpm / 60 * t
    wave = np.sin(phase) + 0.35 * np.sin(2 * phase + 0.6)  # beat + harmonic
    rel = 1 + pulse * wave[:, None] * BLOOD / BLOOD.mean()
    brightness = 1 + drift * np.sin(2 * np.pi * 0.03 * t)
    if walk:
        brightness = brightness + np.cumsum(rng.normal(0, walk, len(t)))
    if bob_bpm:
        brightness = brightness * (1 + bob * np.sin(2 * np.pi * bob_bpm / 60 * t))
    return SKIN * rel * brightness[:, None] + rng.normal(0, noise, (len(t), 3))


# --- Phase 2: many regions with a known pulse map --------------------------------------

NOISE_AT_5000_PX = 0.15  # levels of noise left after averaging 5,000 pixels (as skin_colour)


def region_colours(
    t_ms: np.ndarray,
    rng: np.random.Generator,
    strength: np.ndarray,
    delay_ms: np.ndarray | None = None,
    pixels: np.ndarray | None = None,
    bpm: float = 72.0,
    pulse: float = 0.004,
    drift: float = 0.08,
    bob_bpm: float | None = None,
    bob: float = 0.0,
) -> np.ndarray:
    """Colours (N, R, 3) of R skin regions whose pulse map is known exactly.

    strength: (R,) how strongly each region pulses, relative to `pulse`
        (1.0 = a 0.4% pulse, 0 = no pulse at all).
    delay_ms: (R,) how late each region's pulse arrives (default 0).
    pixels: (R,) pixels averaged per region (default 5,000). Fewer pixels,
        more noise: noise grows as 1/sqrt(pixels), as real averaging does.
    Exposure drift and head bob are the same for every region (they come
    from the camera and the light, not the skin).
    """
    t = np.asarray(t_ms, dtype=np.float64) / 1000
    strength = np.asarray(strength, dtype=np.float64)
    r = len(strength)
    delay = np.zeros(r) if delay_ms is None else np.asarray(delay_ms, dtype=np.float64) / 1000
    pixels = np.full(r, 5000.0) if pixels is None else np.asarray(pixels, dtype=np.float64)
    phase = 2 * np.pi * bpm / 60 * (t[:, None] - delay[None, :])  # (N, R)
    wave = np.sin(phase) + 0.35 * np.sin(2 * phase + 0.6)
    rel = 1 + pulse * strength[None, :, None] * wave[:, :, None] * BLOOD / BLOOD.mean()
    brightness = 1 + drift * np.sin(2 * np.pi * 0.03 * t)
    if bob_bpm:
        brightness = brightness * (1 + bob * np.sin(2 * np.pi * bob_bpm / 60 * t))
    noise = NOISE_AT_5000_PX * np.sqrt(5000.0 / pixels)
    return SKIN * rel * brightness[:, None, None] + rng.normal(0, 1, (len(t), r, 3)) * noise[None, :, None]


def demo_pattern(regions, asymmetry: float = 1.0) -> tuple[np.ndarray, np.ndarray]:
    """The simulator's known pulse map, from each region's place on the face.

    Strength: forehead 1.0, cheeks 0.8, nose 0.4, chin and jaw 0.6.
    Delay: 0 ms at the bottom of the face rising to 30 ms at the top (a made-up
    gradient, only so a timing map has something to find).
    asymmetry: the subject's LEFT side pulses this much as strongly (1.0 = symmetric).
    Returns (strength (R,), delay_ms (R,)), in the order of `regions`.
    """
    centre = np.array([r.centre for r in regions], dtype=np.float64)
    x, y = centre[:, 0], centre[:, 1]
    strength = np.where(y > 3.5, 1.0, np.where(y < -3.0, 0.6, 0.8))
    strength = np.where((np.abs(x) < 1.6) & (y > -2.5) & (y < 2.5), 0.4, strength)
    strength = strength * np.where(x > 0, asymmetry, 1.0)
    delay = 30.0 * (y - y.min()) / (y.max() - y.min())
    return strength, delay
