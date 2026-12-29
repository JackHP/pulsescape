"""From colour to pulse: three ways to turn R, G, B over time into one pulse signal.

What the camera sees: with each heartbeat, a little more blood flows into
the skin. Blood absorbs light, green most of all, so the skin gets very
slightly darker, mostly in green, then recovers. The change is tiny: well
under 1% of the brightness.

The problem: other things change the colour far more than that. If your head
moves, the light changes, or the camera adjusts its exposure, ALL colours
get brighter or darker together. Those changes can be 10-100x bigger than
the pulse.

The key observation behind POS and CHROM: brightness changes scale R, G and
B by the same factor, while the pulse changes them by DIFFERENT amounts
(mostly green). So if we first express each colour relative to its own
recent average ("1% above normal"), a brightness change becomes the same
number in all three channels, and any combination of channels whose
weights add up to zero cancels it out. The pulse, being uneven across the
channels, survives.

  GREEN  the simplest method: just the green channel. Works when you sit
         still in steady light; easily fooled otherwise. A baseline.
  CHROM  (de Haan & Jeanne, 2013) two colour-difference signals, X and Y,
         combined so that the remaining distortion cancels.
  POS    (Wang et al., 2017) "plane orthogonal to skin": projects the
         relative colour onto two directions that ignore brightness, then
         combines them, re-tuned every 1.6 seconds. Usually the most robust;
         our main method.

All functions take evenly sampled RGB (N, 3) and return a pulse signal (N,)
in relative units (0.01 = 1% change), not yet band-passed.
"""

from __future__ import annotations

import numpy as np

from .filters import bandpass, moving_mean

WINDOW_S = 1.6  # short enough to follow lighting changes, long enough for >=1 beat at 40 BPM


def green(rgb: np.ndarray, fs: float) -> np.ndarray:
    """Green relative to its recent average, sign flipped so more blood = up."""
    g = rgb[:, 1]
    return -(g / moving_mean(g, int(round(WINDOW_S * fs))) - 1.0)


def pos(rgb: np.ndarray, fs: float, window_s: float = WINDOW_S, chunk: int = 4096) -> np.ndarray:
    """Plane-Orthogonal-to-Skin (Wang, den Brinker, Stuijk & de Haan, 2017).

    A short window (1.6 s) slides along one sample at a time. In each window:
      1. divide each colour by its average in the window (relative colour);
      2. project onto two fixed directions that ignore brightness:
             s1 = G - B          s2 = -2R + G + B
         (each set of weights sums to zero, so a change that's equal in
         R, G and B gives 0);
      3. s1 and s2 each still contain some distortion (e.g. shine on the
         skin), with opposite signs; scaling s2 to s1's size before adding
         makes those parts cancel while the pulse adds up: h = s1 + a * s2;
      4. remove h's average and add it into the output.
    Every sample ends up estimated by several overlapping windows; we
    average them. (All windows in a chunk are computed at once with numpy,
    which is much faster than one at a time but does exactly the same.)
    """
    from numpy.lib.stride_tricks import sliding_window_view

    rgb = np.asarray(rgb, dtype=np.float64)
    n = rgb.shape[0]
    length = min(n, int(round(window_s * fs)))
    pulse = np.zeros(n)
    coverage = np.zeros(n)
    all_windows = sliding_window_view(rgb, length, axis=0)  # (n - length + 1, 3, length), no copy
    for first in range(0, n - length + 1, chunk):
        starts = np.arange(first, min(first + chunk, n - length + 1))
        windows = all_windows[starts]
        relative = windows / windows.mean(axis=2, keepdims=True)  # step 1
        s1 = relative[:, 1] - relative[:, 2]  # step 2
        s2 = -2 * relative[:, 0] + relative[:, 1] + relative[:, 2]
        sd1, sd2 = s1.std(axis=1), s2.std(axis=1)
        alpha = np.divide(sd1, sd2, out=np.zeros_like(sd1), where=sd2 > 0)
        h = s1 + alpha[:, None] * s2  # step 3
        h -= h.mean(axis=1, keepdims=True)  # step 4
        for j in range(length):  # overlap-add: window k covers samples starts[k] .. starts[k]+length-1
            pulse[starts + j] += h[:, j]
            coverage[starts + j] += 1
    return pulse / np.maximum(coverage, 1)


def chrom(rgb: np.ndarray, fs: float, window_s: float = WINDOW_S) -> np.ndarray:
    """Chrominance method (de Haan & Jeanne, 2013)."""
    n = rgb.shape[0]
    length = int(round(window_s * fs))
    relative = rgb / moving_mean(rgb, length)
    r, g, b = relative[:, 0], relative[:, 1], relative[:, 2]
    # Two colour-difference signals (weights sum to 1, chosen for skin tone so
    # that a white-light brightness change affects both the same way).
    x = bandpass(3.0 * r - 2.0 * g, fs)
    y = bandpass(1.5 * r + g - 1.5 * b, fs)
    if n < length:
        alpha = x.std() / y.std() if y.std() > 0 else 0.0
        return x - alpha * y
    # Re-tune the balance every half window; blend windows smoothly (Hann).
    out = np.zeros(n)
    weight = np.zeros(n)
    taper = np.hanning(length)
    hop = max(1, length // 2)
    starts = list(range(0, n - length + 1, hop))
    if starts[-1] != n - length:
        starts.append(n - length)  # make sure the end is covered
    for start in starts:
        xs, ys = x[start:start + length], y[start:start + length]
        alpha = xs.std() / ys.std() if ys.std() > 0 else 0.0
        out[start:start + length] += taper * (xs - alpha * ys)
        weight[start:start + length] += taper
    return out / np.maximum(weight, 1e-9)


METHODS = {"pos": pos, "chrom": chrom, "green": green}
