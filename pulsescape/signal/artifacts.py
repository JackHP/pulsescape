"""Spot sudden brightness or colour jumps that aren't pulse.

The pulse changes a patch's colour by well under 1%, smoothly, over a
fraction of a second. Two kinds of change are different and worth flagging:

  COMMON jumps: every patch changes together in one frame. Usually the
  camera's auto-exposure stepping (this iPhone can't lock it), a light
  switching on or changing colour, or a shadow passing. Slow common drifts
  are harmless (POS and CHROM divide them out); sudden steps ring through
  the band-pass filter and can look like a heartbeat.

  PATCH jumps: one patch changes sharply while the others don't. Usually
  movement (the patch slides onto a different bit of skin), a hand or hair
  crossing it, or a reflection.

Each colour channel (R, G, B) is checked separately: a change in the
light's colour can step one channel while overall brightness barely moves.

Thresholds come from a real 90 s seated recording on the iPhone: changes
common to all patches never exceeded 1.03% per frame (99% under 0.63%), and
single patches rarely went above 1%. We flag common jumps over 1.5% and
patch jumps over 3%.
"""

from __future__ import annotations

import numpy as np

COMMON_JUMP = 0.015
PATCH_JUMP = 0.03


def brightness_jumps(rgb: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """rgb: (N, P, 3) evenly sampled colours for P patches.

    Returns (common, patch): a (N,) bool marking frames with a common jump,
    and a (N, P) bool marking per-patch jumps not explained by a common one.
    """
    change = np.zeros_like(rgb, dtype=np.float64)
    change[1:] = np.diff(rgb, axis=0) / rgb[:-1]  # relative frame-to-frame change, per channel
    shared = np.median(change, axis=1)  # (N, 3): the part all patches agree on
    same_direction = np.all(np.sign(change) == np.sign(shared)[:, None, :], axis=1)  # (N, 3)
    common = ((np.abs(shared) > COMMON_JUMP) & same_direction).any(axis=1)
    patch = (np.abs(change - shared[:, None, :]) > PATCH_JUMP).any(axis=2)
    return common, patch
