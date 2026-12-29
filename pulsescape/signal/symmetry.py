"""Left versus right: does one side of the face pulse more strongly than the other?

Every region on the subject's right (R07) has a mirror image on the left
(L07) covering the same piece of anatomy, so we can compare them pair by
pair, and overall.

Per pair: ratio = left strength / right strength (1.0 = the same). Each
strength has a measured uncertainty (from its noise), so we ask whether
the difference is bigger than chance alone would make it:

    z = (left - right) / sqrt(left_err^2 + right_err^2)

"significant" means |z| > 3: a gap of more than 3 combined standard
uncertainties. Why 3 and not the usual 2? There are 42 pairs tested at
once, and the live map is redone every second. At 2 standard uncertainties
pure chance flags about 1 pair in 20, so a perfectly symmetric face would
show about 2 "significant" pairs in every map; at 3 it's about 1 pair in
370 in theory. Measured on 40 symmetric synthetic maps: 9 chance pairs in
all (about one map in four has one; the noise estimates themselves wobble
a little, which makes chance flags somewhat more common than the theory),
and the overall index never.

Which pairs count: both regions must be measurable (enough pixels, facing
the camera, not clipped, not moving: the confidence "quality"), and at
least ONE side must clearly follow the heartbeat. Not both: a cheek covered
by a hand has no pulse at all, and that is exactly the kind of asymmetry
this should show.

Overall index = (total left - total right) / (total left + total right)
over the pairs that count: 0 = symmetric, +0.1 = the left side's pulse is
about 20% stronger in total, -0.1 = the right side's. Same 3-sigma rule.

This compares estimated pulse strengths in an experimental setup. Light
falling unevenly on the face changes it too (one side in shadow), so an
asymmetry here is about the measurement, never a diagnosis.
"""

from __future__ import annotations

import math

import numpy as np

SIGNIFICANT_Z = 3.0
MIN_QUALITY = 0.5  # both regions of a pair must be at least this measurable
MIN_CONFIDENCE = 0.5  # and at least one of them this confident
MIN_RATIO_Z = 2.0  # a ratio needs a right-side strength clearly above its noise


def pair_order(regions) -> list[tuple[int, int]]:
    """(right index, left index) for every mirror pair, in R01, R02, ... order."""
    index = {r.id: k for k, r in enumerate(regions)}
    pairs = [(k, index[r.mirror]) for k, r in enumerate(regions) if r.side == "right" and r.mirror in index]
    return sorted(pairs, key=lambda p: regions[p[0]].id)


def compare_sides(regions, strength, strength_err, confidence, quality) -> dict:
    """Symmetry part of the map result (all arrays (R,), strengths in %, NaN = unknown)."""
    s = np.asarray(strength, dtype=np.float64)
    e = np.asarray(strength_err, dtype=np.float64)
    conf = np.asarray(confidence, dtype=np.float64)
    qual = np.asarray(quality, dtype=np.float64)

    out_pairs, used = [], []
    for i, j in pair_order(regions):  # i: right, j: left
        entry = {"right": regions[i].id, "left": regions[j].id, "ratio": None, "ratio_err": None,
                 "significant": False}
        counts = (
            np.isfinite([s[i], s[j], e[i], e[j]]).all()
            and min(qual[i], qual[j]) >= MIN_QUALITY
            and max(conf[i], conf[j]) >= MIN_CONFIDENCE
            and e[i] > 0 and e[j] > 0
        )
        if counts:
            used.append((i, j))
            z = (s[j] - s[i]) / math.hypot(e[i], e[j])
            entry["significant"] = bool(abs(z) > SIGNIFICANT_Z)
            if s[i] > MIN_RATIO_Z * e[i]:
                ratio = s[j] / s[i]
                # Relative uncertainties add in quadrature for a ratio.
                rel = math.hypot(e[j] / s[j], e[i] / s[i]) if s[j] > 0 else None
                entry["ratio"] = round(float(ratio), 3)
                entry["ratio_err"] = round(float(ratio * rel), 3) if rel is not None else round(float(e[j] / s[i]), 3)
        out_pairs.append(entry)

    index = index_err = None
    significant = False
    if used:
        right = np.array([i for i, _ in used])
        left = np.array([j for _, j in used])
        total_l, total_r = s[left].sum(), s[right].sum()
        var_l, var_r = (e[left] ** 2).sum(), (e[right] ** 2).sum()
        both = total_l + total_r
        if both > 0:
            idx = (total_l - total_r) / both
            # How the index moves when either total moves, times that total's uncertainty.
            err = 2.0 * math.sqrt(total_r**2 * var_l + total_l**2 * var_r) / both**2
            index, index_err = round(float(idx), 4), round(float(err), 4)
            significant = bool(err > 0 and abs(idx) > SIGNIFICANT_Z * err)
    return {"pairs": out_pairs, "index": index, "index_err": index_err, "significant": significant}
