"""A cleaned pulse trace from the face's skin regions, made for a camera that moves.

The patch pipeline (analyze.py, pipeline.py) averages three patches and needs
every one of them in every frame. Hand-held, regions slide over the skin and
drop out of the picture, and the colour jumps with every small movement. This
module makes one pulse trace from all the skin regions, frame by frame, on
the camera's own frame times, and takes out of it what can be predicted from
things that are NOT pulse:

  1. Each region's colour as a change against its own slow trend (so a region
     can be missing in some frames without shifting any average).
  2. The pulse value of a frame: green minus the middle of red and blue,
     averaged over the regions measured in that frame. A change in brightness
     moves all three colours alike and mostly cancels; blood moves green most.
  3. "References" that describe noise: how each region differs from the
     face's average (a shadow or a region sliding over the skin), the red
     colour (brightness), and blue against red/green (a second colour
     direction). Whatever part of the pulse trace these can explain is
     subtracted (a least-squares fit, kept gentle by a "ridge" so the many
     similar references can't cancel each other with huge factors).
  4. A weight per frame: frames in which the regions disagree with each other
     count less.

Known limit: red is used as a stand-in for brightness, but blood changes red
a little too (about 0.4 of what it does to green). In a picture where
NOTHING else changes the red (perfectly constant light, a made-up face), the
fit subtracts part of the pulse along with it. No real recording so far has
light that steady, and such a clean picture gives a clear 10 s reading, which
the display shows first (livebelief.shown). tests/test_track.py pins this.

The trace is the input of signal/track.py.
"""

from __future__ import annotations

import warnings

import numpy as np
from scipy.linalg import solve
from scipy.ndimage import gaussian_filter1d

TREND = 0.6  # seconds: how slow a colour change must be to count as "trend" (Gaussian standard deviation)
TREND_GRID = 12.0  # bins per second on which the slow trend is smoothed
RIDGE = 0.03  # how gently the references are fitted (share of each reference's energy)
SCATTER_FLOOR = 0.3  # an unusually quiet frame can count at most 1/0.3 times a typical one


def remove_predictable(pulse: np.ndarray, references: np.ndarray) -> np.ndarray:
    """Subtract from `pulse` (N,) the part that the reference traces (N, K) predict.

    Each reference is scaled to the same size first. With many overlapping
    regions two references can carry almost the same information; the ridge
    keeps their fitted factors from growing large and cancelling each other.
    """
    norms = np.sqrt(np.sum(references**2, axis=0))
    design = references / np.maximum(norms, 1e-5)
    gram = design.T @ design
    gram.flat[::len(gram) + 1] += RIDGE
    coef = solve(gram, design.T @ pulse, assume_a="pos", check_finite=False)
    return pulse - design @ coef


def _face_trace(colour: np.ndarray, measured: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """colour (N, R, 3): detrended log colours, 0 where not measured; measured (N, R). -> trace, weight."""
    red, green, blue = np.moveaxis(colour, 2, 0)
    contrast = green - (red + blue) / 2  # step 2 of the module's description
    n = measured.sum(axis=1)
    pulse = contrast.sum(axis=1) / np.maximum(n, 1)

    # Step 3: the references. A region's difference from the face's average
    # describes movement across the skin or a local shadow; red follows
    # brightness; blue against the red/green midpoint is a second colour direction.
    references = np.column_stack(((contrast - pulse[:, None]) * measured, red, blue - (red + green) / 2))
    pulse = remove_predictable(pulse, references)

    # Step 4: if the regions disagree about a colour change, this frame votes
    # less. (Median absolute deviation: a few badly sliding regions don't matter.)
    present = n > 0
    changes = np.where(measured[present], (green - red)[present], np.nan)
    centre = np.nanmedian(changes, axis=1, keepdims=True)
    spread = np.nanmedian(np.abs(changes - centre), axis=1)
    typical = max(np.median(spread), 1e-10)
    weight = np.zeros(len(pulse))
    weight[present] = np.sqrt(n[present]) / np.maximum(spread / typical, SCATTER_FLOOR)
    return pulse, weight


def measured_regions(rgb: np.ndarray, count: np.ndarray) -> np.ndarray:
    """(N, R) bool: the region has pixels and three real, positive colours in that frame."""
    return (np.asarray(count) > 0) & np.all(np.isfinite(rgb) & (rgb > 0), axis=2)


def clean_trace(t_s: np.ndarray, rgb: np.ndarray, count: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """The whole face's cleaned pulse trace and a weight per frame.

    t_s (N,) frame times in seconds; rgb (N, R, 3) region colours, NaN where
    not measured; count (N, R) pixels. Returns (trace (N,), weight (N,));
    weight 0 = nothing measured in that frame.
    """
    t = np.asarray(t_s, np.float64)
    rgb = np.asarray(rgb, np.float64)
    measured = measured_regions(rgb, count)
    if not measured.any():
        return np.zeros(len(t)), np.zeros(len(t))
    # Step 1. Logarithms turn "2% brighter" into the same-sized step on light
    # and dark regions. The slow trend is a smoothed average on a coarse time
    # grid; sums and counts are smoothed separately and divided afterwards, so
    # frames in which a region is missing add nothing to its trend.
    with np.errstate(invalid="ignore", divide="ignore"):
        log_rgb = np.log(np.where(measured[:, :, None], rgb, 1.0))
    bins = np.rint((t - t[0]) * TREND_GRID).astype(int)
    sums = np.zeros((bins[-1] + 1, rgb.shape[1], 4))
    np.add.at(sums, bins, np.concatenate((log_rgb, measured[:, :, None]), axis=2))
    slow = gaussian_filter1d(sums, TREND * TREND_GRID, axis=0, mode="constant")[bins]
    colour = (log_rgb - slow[:, :, :3] / np.maximum(slow[:, :, 3:], 1e-12)) * measured[:, :, None]
    active = measured.any(axis=0)  # regions measured at least once
    with warnings.catch_warnings():
        warnings.simplefilter("ignore", RuntimeWarning)  # a frame with one region has no "spread": expected
        return _face_trace(colour[:, active], measured[:, active])
