"""Skin patches: which pixels belong to each patch, and their average colour.

A patch is a polygon whose corners are face-mesh landmarks, so it moves with
the face. Each frame, we average the colour of every pixel inside it.

Why average? One pixel's colour is noisy (camera sensor noise is larger than
the pulse). Averaging N pixels shrinks random noise by about sqrt(N): with
10,000 pixels, ~100 times. The pulse is the same in all of them, so it
survives the averaging while the noise doesn't.

The phone does this in JavaScript (web/phone/patches.js). This module is the
Python reference using the exact same pixel rule; tests check they agree.
Phase 3's ProRes video input will use it directly.

Pixel rule: a pixel belongs to a patch if its CENTRE (x + 0.5, y + 0.5) is
inside the polygon (even-odd rule). "Clipped" pixels are blown out (any
channel >= 250) or crushed black (all channels <= 5); they carry no pulse.
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from pathlib import Path

import numpy as np

from . import config

PATCHES_FILE = config.SHARED_DIR / "patches.json"
CLIP_HIGH = 250
CLIP_LOW = 5


Corner = tuple[tuple[int, float], ...]  # ((landmark, weight), ...), weights sum to 1


@dataclass(frozen=True)
class Patch:
    """A polygon on the face. Each corner is a landmark, or a weighted blend
    of landmarks (e.g. halfway between two), so patches can sit between the
    mesh's rows of points."""

    id: str
    corners: tuple[Corner, ...]  # in order around the outline
    mirror: str  # id of the patch on the other side of the face (itself if central)

    def polygon(self, points: np.ndarray) -> np.ndarray:
        """Corner positions (k, 2) given all landmark positions (N, 2+)."""
        points = np.asarray(points, dtype=np.float64)  # match JavaScript's 64-bit numbers
        return np.array([sum(w * points[i, :2] for i, w in corner) for corner in self.corners])


def _corner(spec) -> Corner:
    """JSON corner: a landmark number, or [[landmark, weight], ...]."""
    if isinstance(spec, int):
        return ((spec, 1.0),)
    corner = tuple((int(i), float(w)) for i, w in spec)
    if abs(sum(w for _, w in corner) - 1.0) > 1e-6:
        raise ValueError(f"corner weights must sum to 1: {spec}")
    return corner


def load_patches(path: Path = PATCHES_FILE) -> list[Patch]:
    data = json.loads(path.read_text(encoding="utf-8"))
    return [
        Patch(p["id"], tuple(_corner(c) for c in p["corners"]), p["mirror"]) for p in data["patches"]
    ]


def row_spans(poly: np.ndarray, height: int, width: int):
    """Yield (y, x_start, x_end) runs of pixels whose centres are inside `poly`.

    poly: (k, 2) corner positions in pixels. For each pixel row we find where
    the row's centre line crosses the outline; pixels between the 1st and 2nd
    crossing are inside, between the 3rd and 4th, and so on.
    """
    xs, ys = poly[:, 0], poly[:, 1]
    x0s, y0s = xs, ys
    x1s, y1s = np.roll(xs, -1), np.roll(ys, -1)
    top = max(0, int(np.floor(ys.min())))
    bottom = min(height - 1, int(np.ceil(ys.max())))
    for y in range(top, bottom + 1):
        yc = y + 0.5
        crosses = (y0s <= yc) != (y1s <= yc)  # edge spans this row (half-open: no double count at corners)
        if not crosses.any():
            continue
        t = (yc - y0s[crosses]) / (y1s[crosses] - y0s[crosses])
        xc = np.sort(x0s[crosses] + t * (x1s[crosses] - x0s[crosses]))
        for a, b in zip(xc[0::2], xc[1::2]):
            # pixel x is inside when a <= x + 0.5 < b
            start = max(0, int(np.ceil(a - 0.5)))
            end = min(width, int(np.ceil(b - 0.5)))
            if end > start:
                yield y, start, end


def average_patches(
    image: np.ndarray, landmarks: np.ndarray, patches: list[Patch]
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Mean R, G, B, clipped fraction and pixel count for each patch.

    image: (H, W, 3) uint8 RGB. landmarks: (N, 2+) with x, y in 0..1.
    Returns (rgb (P, 3) float32, clipped (P,) float32, count (P,) uint32).
    """
    h, w = image.shape[:2]
    rgb = np.zeros((len(patches), 3), np.float32)
    clipped = np.zeros(len(patches), np.float32)
    count = np.zeros(len(patches), np.uint32)
    for i, patch in enumerate(patches):
        poly = patch.polygon(landmarks) * np.array([w, h])
        total = np.zeros(3, np.int64)
        n = n_clip = 0
        for y, x_start, x_end in row_spans(poly, h, w):
            px = image[y, x_start:x_end].astype(np.int64)
            total += px.sum(axis=0)
            n += x_end - x_start
            n_clip += int(((px.max(axis=1) >= CLIP_HIGH) | (px.max(axis=1) <= CLIP_LOW)).sum())
        if n:
            rgb[i] = total / n
            clipped[i] = n_clip / n
            count[i] = n
    return rgb, clipped, count
