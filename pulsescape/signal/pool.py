"""Combine the patches into one whole-face signal without inventing a pulse.

The obvious way is to pool every patch's pixels (an average weighted by
pixel count). It has a trap: the patches have slightly different colours
(forehead vs cheeks), and their pixel counts change as the head moves or
turns. If one patch's share of the pixels goes up and down, the pooled
colour goes up and down with it, even though no skin changed colour. In
the red-team review, three patches of constant colour, with one patch's
area wobbling 1.5 times a second, produced a "clear" 90 BPM.

So instead:
  1. express each patch relative to its own average colour (1.0 = its usual
     colour), which removes the colour differences between patches; then
  2. combine them with FIXED weights: each patch's average pixel count over
     the whole stretch of data. Bigger patches still count more (they are
     less noisy), but changes in size from frame to frame can't move the
     result.
The pulse methods only look at relative changes, so working in "relative to
usual" units loses nothing.
"""

from __future__ import annotations

import numpy as np


def pool_face(rgb: np.ndarray, count: np.ndarray) -> np.ndarray:
    """rgb (N, P, 3) patch colours, count (N, P) pixels -> (N, 3) whole-face colour, about 1.0."""
    relative = rgb / rgb.mean(axis=0, keepdims=True)
    weights = count.astype(np.float64).mean(axis=0)
    weights = weights / weights.sum()
    return (relative * weights[None, :, None]).sum(axis=1)
