"""Design the Phase 2 skin regions on MediaPipe's canonical face.

Run `python -m pulsescape regions` to (re)generate shared/regions.json and
the preview docs/regions.png. The steps:

  1. Leave out triangles that aren't good skin to measure: the eyes with
     their lids and lashes, the eyebrows, the lips, the nostrils (dark and
     shadowed), the face's outer edge (hairline, ears, under the jaw: often
     hair or background), and surfaces turned well away from the camera.
  2. Cut the rest of the subject's RIGHT half into squares (as seen from
     the front), so each region covers about the same number of camera
     pixels, and so has about the same amount of noise.
  3. Where a square is split into separate pieces (e.g. by the eye), each
     piece is its own region; pieces that are too small join a neighbour.
  4. Mirror every region onto the left half. The mesh is exactly
     symmetric, so region R07 and its mirror L07 compare like with like.

Feature outlines are MediaPipe's own lists (FACEMESH_LIPS, _LEFT_EYE etc.
in face_mesh_connections.py). Tests check them against the mesh: every
step along an outline is a mesh edge, the loops close, and the face oval is
exactly the mesh's outer edge.
"""

from __future__ import annotations

import colorsys
import json
from collections import defaultdict
from pathlib import Path

import numpy as np

from .facemesh import CanonicalFace, load_canonical_face
from .regions import REGIONS_FILE, triangle_spans

FEATURES = {
    "face_oval": [10, 338, 297, 332, 284, 251, 389, 356, 454, 323, 361, 288, 397, 365, 379, 378, 400, 377, 152,
                  148, 176, 149, 150, 136, 172, 58, 132, 93, 234, 127, 162, 21, 54, 103, 67, 109],
    "lips_outer": [61, 146, 91, 181, 84, 17, 314, 405, 321, 375, 291, 409, 270, 269, 267, 0, 37, 39, 40, 185],
    "lips_inner": [78, 95, 88, 178, 87, 14, 317, 402, 318, 324, 308, 415, 310, 311, 312, 13, 82, 81, 80, 191],
    "eye_right": [33, 7, 163, 144, 145, 153, 154, 155, 133, 173, 157, 158, 159, 160, 161, 246],
    "eye_left": [263, 249, 390, 373, 374, 380, 381, 382, 362, 398, 384, 385, 386, 387, 388, 466],
    # Eyebrow outlines: the lower edge from the outer end inwards, then the upper edge back out.
    "brow_right": [46, 53, 52, 65, 55, 107, 66, 105, 63, 70],
    "brow_left": [276, 283, 282, 295, 285, 336, 296, 334, 293, 300],
}

CELL_CM = 1.3  # region size seen from the front (tuned to give ~100 regions)
EYE_MARGIN_CM = 0.45  # eyelids and lashes around the eye opening
BROW_MARGIN_CM = 0.35
LIP_MARGIN_CM = 0.25
EDGE_MARGIN_CM = 0.5  # face outline: hairline, ears, under the jaw
MIN_FACING = 0.35  # drop surfaces turned more than ~70 degrees from the camera
NOSTRIL_NORMAL_Y = -0.45  # nose underside: surfaces facing clearly downwards...
NOSTRIL_BOX = (2.6, -3.4, -0.8)  # ...within |x| < 2.6 cm and y between -3.4 and -0.8 cm
MIN_PIECE = 0.65  # pieces smaller than this fraction of a full square join a neighbour


def _inside(poly: np.ndarray, pts: np.ndarray) -> np.ndarray:
    """Even-odd point-in-polygon for many points. poly (k, 2), pts (n, 2)."""
    x, y = pts[:, 0][:, None], pts[:, 1][:, None]
    x0, y0 = poly[:, 0][None, :], poly[:, 1][None, :]
    x1, y1 = np.roll(poly[:, 0], -1)[None, :], np.roll(poly[:, 1], -1)[None, :]
    crosses = (y0 <= y) != (y1 <= y)
    with np.errstate(divide="ignore", invalid="ignore"):
        xc = x0 + (y - y0) / (y1 - y0) * (x1 - x0)
    return ((crosses & (x < xc)).sum(axis=1) % 2) == 1


def _distance(poly: np.ndarray, pts: np.ndarray) -> np.ndarray:
    """Distance from each point to a closed outline. poly (k, 2), pts (n, 2)."""
    a, b = poly, np.roll(poly, -1, axis=0)
    ab = b - a
    t = np.clip(((pts[:, None, :] - a[None]) * ab[None]).sum(-1) / (ab**2).sum(-1)[None], 0, 1)
    closest = a[None] + t[..., None] * ab[None]
    return np.linalg.norm(pts[:, None, :] - closest, axis=-1).min(axis=1)


def triangle_geometry(face: CanonicalFace) -> dict:
    p = face.vertices[face.triangles]
    cross = np.cross(p[:, 1] - p[:, 0], p[:, 2] - p[:, 0])
    return {
        "centroid": p.mean(axis=1),
        "normal": cross / np.linalg.norm(cross, axis=1, keepdims=True),  # z > 0: facing the camera
        "front_area": 0.5 * np.abs(cross[:, 2]),  # area seen from the front, cm2
    }


def exclusion_reasons(face: CanonicalFace) -> np.ndarray:
    """Step 1: for each triangle, why it's left out ("" = good skin). First matching reason wins."""
    v, tri = face.vertices, face.triangles
    g = triangle_geometry(face)
    xy, normal = g["centroid"][:, :2], g["normal"]

    def touches(*names):
        return np.isin(tri, [i for n in names for i in FEATURES[n]]).any(axis=1)

    def near(name, margin):
        poly = v[FEATURES[name], :2]
        return _inside(poly, xy) | (_distance(poly, xy) < margin)

    bx, by_low, by_high = NOSTRIL_BOX
    oval = v[FEATURES["face_oval"], :2]
    # Around the eyes and lips the mesh is fine, so any triangle touching the
    # outline goes. On the forehead the triangles are big (1-2 cm2) and many
    # touch an eyebrow point or the hairline: judge those by where their
    # middle is, or the whole forehead would be thrown out.
    rules = [
        ("eye", touches("eye_right", "eye_left") | near("eye_right", EYE_MARGIN_CM) | near("eye_left", EYE_MARGIN_CM)),
        ("brow", near("brow_right", BROW_MARGIN_CM) | near("brow_left", BROW_MARGIN_CM)),
        ("lips", touches("lips_outer") | near("lips_outer", LIP_MARGIN_CM)),
        ("nostril", (normal[:, 1] < NOSTRIL_NORMAL_Y) & (np.abs(xy[:, 0]) < bx) & (xy[:, 1] > by_low)
         & (xy[:, 1] < by_high)),
        ("edge", _distance(oval, xy) < EDGE_MARGIN_CM),
        ("side", normal[:, 2] < MIN_FACING),
        ("midline", xy[:, 0] == 0),  # a triangle centred exactly on the centre line can't go to either side
    ]
    reason = np.array([""] * len(tri), dtype=object)
    for why, mask in rules:
        reason[(reason == "") & mask] = why
    return reason


def build(cell_cm: float = CELL_CM) -> tuple[dict, np.ndarray]:
    """Returns (regions.json content, per-triangle reason for being left out)."""
    face = load_canonical_face()
    tri, mirror = face.triangles, face.mirror_map()
    g = triangle_geometry(face)
    centroid, front_area = g["centroid"], g["front_area"]
    reason = exclusion_reasons(face)

    # 2. Squares on the right half (the subject's right: negative x).
    right = np.flatnonzero((reason == "") & (centroid[:, 0] < 0))
    y_top = centroid[right, 1].max() + 1e-9
    cell = {t: (int((y_top - centroid[t, 1]) // cell_cm), int(-centroid[t, 0] // cell_cm)) for t in right}

    neighbours = defaultdict(set)  # triangles sharing an edge
    by_edge = defaultdict(list)
    for t, (a, b, c) in enumerate(tri):
        for e in ((a, b), (b, c), (c, a)):
            by_edge[tuple(sorted(e))].append(t)
    for ts in by_edge.values():
        for t in ts:
            neighbours[t].update(u for u in ts if u != t)

    # 3. Connected pieces within each square; small pieces join a neighbour.
    by_cell = defaultdict(set)
    for t in right:
        by_cell[cell[t]].add(t)
    pieces: list[set[int]] = []
    for members in by_cell.values():
        left_over = set(members)
        while left_over:
            stack, piece = [left_over.pop()], set()
            while stack:
                t = stack.pop()
                piece.add(t)
                for u in neighbours[t] & left_over:
                    left_over.discard(u)
                    stack.append(u)
            pieces.append(piece)

    def area(piece):
        return float(front_area[list(piece)].sum())

    while True:
        small = [k for k, pc in enumerate(pieces) if area(pc) < MIN_PIECE * cell_cm**2]
        if not small:
            break
        k = min(small, key=lambda k: area(pieces[k]))
        touching = [j for j, pc in enumerate(pieces) if j != k and any(neighbours[t] & pc for t in pieces[k])]
        if touching:
            pieces[min(touching, key=lambda j: area(pieces[j]))] |= pieces[k]
        else:
            for t in pieces[k]:
                reason[t] = "isolated"  # (its mirror image is marked after mirroring, below)
        del pieces[k]

    def centre(piece):
        idx = list(piece)
        w = front_area[idx]
        return (centroid[idx] * w[:, None]).sum(axis=0) / w.sum()

    # Order: top to bottom, then from the centre line outwards.
    pieces.sort(key=lambda pc: (round(-centre(pc)[1] / cell_cm), -centre(pc)[0]))

    # 4. Mirror onto the left half, keeping each triangle's own corner order.
    index_of = {tuple(sorted(int(i) for i in t)): n for n, t in enumerate(tri)}
    regions = []
    in_region = np.zeros(len(tri), bool)
    for k, piece in enumerate(pieces, start=1):
        idx = sorted(piece)
        mirrored = [index_of[tuple(sorted(int(i) for i in mirror[tri[t]]))] for t in idx]
        in_region[idx] = True
        in_region[mirrored] = True
        c = centre(piece)
        a = round(area(piece), 3)
        for rid, mid, side, ts, cx in ((f"R{k:02d}", f"L{k:02d}", "right", idx, c[0]),
                                       (f"L{k:02d}", f"R{k:02d}", "left", mirrored, -c[0])):
            regions.append({
                "id": rid, "side": side, "mirror": mid,
                "centre": [round(float(cx), 3), round(float(c[1]), 3), round(float(c[2]), 3)],
                "area_cm2": a,
                "triangles": [[int(i) for i in tri[t]] for t in ts],
            })

    # Left-half triangles not in any region mirror right-half ones that were left out.
    reason[(reason == "") & ~in_region] = "isolated"
    counts = defaultdict(int)
    for why in reason:
        if why:
            counts[why] += 1
    data = {
        "version": 1,
        "note": "Generated by `python -m pulsescape regions` (pulsescape/regions_build.py). Do not edit by hand.",
        "cell_cm": cell_cm,
        "features": FEATURES,
        "excluded_triangles": dict(sorted(counts.items())),
        "regions": regions,
    }
    return data, reason


def write_json(data: dict, path: Path = REGIONS_FILE) -> None:
    """One region per line: readable, and diffs stay small."""
    head = {k: v for k, v in data.items() if k != "regions"}
    text = json.dumps(head, indent=1)[:-2] + ',\n "regions": [\n'
    text += ",\n".join("  " + json.dumps(r, separators=(", ", ": ")) for r in data["regions"])
    text += "\n ]\n}\n"
    json.loads(text)  # must still be valid JSON
    path.write_bytes(text.encode("utf-8"))  # LF line endings on Windows too (the repo stores text as LF)


GREYS = {"eye": 70, "brow": 95, "lips": 120, "nostril": 140, "edge": 175, "side": 200, "midline": 215, "isolated": 230}


def render_preview(data: dict, reason: np.ndarray, out: Path, scale: float = 40.0) -> None:
    """Front view of the canonical face: each mirror pair of regions in its own
    colour, left-out skin in shades of grey (darkest: eyes), borders dark."""
    from .preview import _write_png

    face = load_canonical_face()
    v, tri = face.vertices, face.triangles
    pad = 20
    lo, hi = v[:, :2].min(axis=0), v[:, :2].max(axis=0)
    w = int((hi[0] - lo[0]) * scale) + 2 * pad
    h = int((hi[1] - lo[1]) * scale) + 2 * pad
    pts = np.column_stack([(v[:, 0] - lo[0]) * scale + pad, (hi[1] - v[:, 1]) * scale + pad])

    index_of = {tuple(sorted(int(i) for i in t)): n for n, t in enumerate(tri)}
    colour_of = np.array([(255, 255, 255)] * len(tri))
    label_of = np.full(len(tri), -1)
    for n, why in enumerate(reason):
        if why:
            colour_of[n] = (GREYS[why],) * 3
            label_of[n] = -10 - list(GREYS).index(why)
    for i, r in enumerate(data["regions"]):
        k = int(r["id"][1:])
        rgb = colorsys.hsv_to_rgb((k * 0.618034) % 1.0, 0.45, 0.95)
        for t in r["triangles"]:
            n = index_of[tuple(sorted(t))]
            colour_of[n] = [int(255 * c) for c in rgb]
            label_of[n] = i

    img = np.full((h, w, 3), 255, np.uint8)
    label = np.full((h, w), -100, np.int32)
    for n, t in enumerate(tri):
        for y, x0, x1 in triangle_spans(pts[t[0]], pts[t[1]], pts[t[2]], h, w):
            img[y, x0:x1] = colour_of[n]
            label[y, x0:x1] = label_of[n]
    border = np.zeros((h, w), bool)
    border[:, 1:] |= label[:, 1:] != label[:, :-1]
    border[1:, :] |= label[1:, :] != label[:-1, :]
    img[border & (label >= 0)] = (40, 40, 40)
    _write_png(out, img)
