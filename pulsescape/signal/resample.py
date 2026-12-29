"""Turn unevenly timed frames into evenly spaced samples.

Why: the tools that find a heart rate (filters, the Fourier transform)
assume samples are evenly spaced in time, e.g. exactly every 1/30 s. Real
frames aren't: intervals wobble by a millisecond or two (jitter), and
sometimes frames are missing. Treating them as evenly spaced anyway would
slightly stretch and squash the pulse wave, blurring the heart rate.

How: we lay down an even time grid (every 1/30 s) and, for each grid point,
draw a straight line between the two real frames either side of it and
read off the value there (linear interpolation). The pulse changes slowly
compared with 1/30 s, so a straight line between neighbours is very close
to the truth.

Gaps: across a long gap (say half a second with no frames) a straight line
is pure guesswork, so grid points inside such gaps are marked invalid.
Later steps ignore heart-rate windows that contain too many invalid points.
"""

from __future__ import annotations

import numpy as np

DEFAULT_FS = 30.0  # samples per second on the even grid
MAX_GAP_S = 0.25  # longer gaps than this make the grid points inside them invalid


def resample_uniform(
    t_ms: np.ndarray, values: np.ndarray, fs: float = DEFAULT_FS, max_gap_s: float = MAX_GAP_S
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Interpolate `values` (N, ...) taken at times `t_ms` (N,) onto an even grid.

    Returns (t_s, resampled, valid): grid times in seconds from the first
    frame, the values on the grid (M, ...), and which grid points are trusted.
    """
    t_ms = np.asarray(t_ms, dtype=np.float64)
    order = np.argsort(t_ms, kind="stable")  # frames should already be in order; be safe
    t = (t_ms[order] - t_ms[order[0]]) / 1000.0
    v = np.asarray(values, dtype=np.float64)[order]
    keep = np.concatenate([[True], np.diff(t) > 0])  # drop duplicate timestamps
    t, v = t[keep], v[keep]
    if len(t) < 2:
        raise ValueError("need at least two frames with different times")

    grid = np.arange(0.0, t[-1], 1.0 / fs)
    flat = v.reshape(len(t), -1)
    out = np.column_stack([np.interp(grid, t, flat[:, k]) for k in range(flat.shape[1])])
    out = out.reshape((len(grid),) + v.shape[1:])

    # For each grid point, how far apart are the real frames either side?
    after = np.clip(np.searchsorted(t, grid, side="right"), 1, len(t) - 1)
    span = t[after] - t[after - 1]
    valid = span <= max_gap_s
    return grid, out, valid
