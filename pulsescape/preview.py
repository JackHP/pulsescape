"""Draw the patches on MediaPipe's canonical face and save a PNG.

    .venv\\Scripts\\python.exe -m pulsescape patches-preview docs/patches.png

Shows the face mesh (front view) with each patch filled in, so patch choices
can be checked by eye before anyone tests them on a real face.
"""

from __future__ import annotations

import struct
import zlib
from pathlib import Path

import numpy as np

from .facemesh import load_canonical_face
from .patches import load_patches, row_spans

COLOURS = [(255, 120, 60), (60, 200, 255), (120, 255, 120), (255, 220, 60), (220, 120, 255)]


def _write_png(path: Path, rgb: np.ndarray) -> None:
    h, w, _ = rgb.shape
    raw = b"".join(b"\x00" + rgb[y].tobytes() for y in range(h))

    def chunk(tag: bytes, data: bytes) -> bytes:
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data))

    png = b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0))
    png += chunk(b"IDAT", zlib.compress(raw, 9)) + chunk(b"IEND", b"")
    path.write_bytes(png)


def _line(img: np.ndarray, p: np.ndarray, q: np.ndarray, colour) -> None:
    n = int(max(abs(q - p)) * 2) + 1
    for t in np.linspace(0, 1, n):
        x, y = (p + t * (q - p)).round().astype(int)
        if 0 <= y < img.shape[0] and 0 <= x < img.shape[1]:
            img[y, x] = colour


def render(out: Path, size: int = 700) -> None:
    face = load_canonical_face()
    patches = load_patches()
    v = face.vertices
    # Front view as seen by the camera: the subject's right side (negative x)
    # appears on the image's left, y up -> image rows down.
    lo, hi = v[:, :2].min(axis=0), v[:, :2].max(axis=0)
    scale = (size - 40) / (hi - lo).max()
    pts = np.column_stack([(v[:, 0] - lo[0]) * scale + 20, (hi[1] - v[:, 1]) * scale + 20])
    h = int((hi[1] - lo[1]) * scale + 40)
    img = np.full((h, size, 3), 11, np.uint8)

    for i, patch in enumerate(patches):
        colour = np.array(COLOURS[i % len(COLOURS)])
        for y, a, b in row_spans(patch.polygon(pts), h, size):
            img[y, a:b] = (img[y, a:b] * 0.4 + colour * 0.6).astype(np.uint8)
    for tri in face.triangles:
        for a, b in ((0, 1), (1, 2), (2, 0)):
            _line(img, pts[tri[a]], pts[tri[b]], (70, 80, 95))
    for i, patch in enumerate(patches):
        poly = patch.polygon(pts)
        for k in range(len(poly)):
            _line(img, poly[k], poly[(k + 1) % len(poly)], COLOURS[i % len(COLOURS)])
    out.parent.mkdir(parents=True, exist_ok=True)
    _write_png(out, img)
    print(f"Wrote {out} ({len(patches)} patches: {', '.join(p.id for p in patches)})")
