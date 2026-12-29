"""Draw a pulse map (compute_map's result) as a PNG: the canonical face seen from the front.

Same pixel rasterizer as the regions preview (regions_build.render_preview),
no plotting library needed. Shown as in a mirror, like the phone screen and
the viewer: the subject's RIGHT side is on the image's right.

Views:
  strength    estimated pulse strength, % of brightness (one-hue blue scale:
              light = weak, dark = strong)
  delay       how late each region pulses vs the whole face, ms (blue =
              earlier, red = later, grey = same time)
  confidence  0..1 (blue scale; the viewer greys out below 0.5)
  symmetry    each region vs its mirror image: red = pulses more strongly
              than its mirror, blue = less (scale: half to double)
  change      strength vs a saved baseline (needs a compare() result):
              blue = weaker now, red = stronger

Region colours with a striped grey mean "low confidence: not shown";
flat light grey is skin the map leaves out, darker grey the eyes, brows
and lips. In symmetry and change views a dark outline marks differences
beyond the measurement noise. Everything here is an estimate from an
experimental setup, and the image says so.
"""

from __future__ import annotations

import math
from pathlib import Path

import numpy as np

from .confidence import SHOW_THRESHOLD
from .facemesh import load_canonical_face
from .regions import load_regions, triangle_spans

VIEWS = ("strength", "delay", "confidence", "symmetry", "change")

SURFACE = (252, 252, 251)
INK = (26, 26, 25)
MUTED = (110, 110, 106)
LEFT_OUT = (214, 213, 208)  # skin the map leaves out
FEATURE = (186, 185, 180)  # eyes, brows, lips, nostrils
HATCH = ((246, 245, 242), (169, 168, 163))  # low confidence: stripes, so it can't be mistaken for "no change" grey
# One-hue blue ramp (light = little, dark = a lot) and a blue <-> red diverging
# ramp with a neutral grey middle (the dataviz reference palette).
SEQUENTIAL = ["#cde2fb", "#86b6ef", "#3987e5", "#1c5cab", "#0d366b"]
DIVERGING = ["#104281", "#3987e5", "#f0efec", "#e66767", "#9c1f1e"]

TITLES = {
    "strength": ("ESTIMATED PULSE STRENGTH", "% OF BRIGHTNESS - EXPERIMENTAL"),
    "delay": ("ESTIMATED PULSE DELAY", "MS AFTER THE WHOLE FACE - EXPERIMENTAL"),
    "confidence": ("MAP CONFIDENCE", "0-1, BELOW 0.5 NOT SHOWN - EXPERIMENTAL"),
    "symmetry": ("LEFT/RIGHT SYMMETRY", "STRENGTH VS MIRROR REGION - EXPERIMENTAL"),
    "change": ("CHANGE VS BASELINE", "ESTIMATED STRENGTH - EXPERIMENTAL"),
}


def _hex(c: str) -> np.ndarray:
    return np.array([int(c[i:i + 2], 16) for i in (1, 3, 5)], dtype=np.float64)


def colour_scale(stops: list[str], t: float) -> tuple[int, int, int]:
    """Colour at t (0..1) along evenly spaced stops, straight lines between them."""
    t = min(1.0, max(0.0, float(t)))
    pos = t * (len(stops) - 1)
    k = min(int(pos), len(stops) - 2)
    c = _hex(stops[k]) * (1 - (pos - k)) + _hex(stops[k + 1]) * (pos - k)
    return tuple(int(round(v)) for v in c)


def _nice(x: float) -> float:
    """Round up to 1, 2 or 5 times a power of ten (for scale ends)."""
    if x <= 0 or not math.isfinite(x):
        return 1.0
    p = 10 ** math.floor(math.log10(x))
    return next(m * p for m in (1, 2, 2.5, 5, 10) if m * p >= x * 0.999)


def _fmt(x: float) -> str:
    return f"{x:.2f}".rstrip("0").rstrip(".") if abs(x) < 10 else f"{x:.0f}"


# --- a tiny 5x7 pixel font (capitals, digits, a little punctuation) ---------------------

_GLYPHS = {
    "A": ".###." + "#...#" * 2 + "#####" + "#...#" * 3, "B": "####.#...##...#####.#...##...#####.",
    "C": ".###.#...##....#....#....#...#.###.", "D": "####.#...##...##...##...##...#####.",
    "E": "######....#....####.#....#....#####", "F": "######....#....####.#....#....#....",
    "G": ".###.#...##....#.####...##...#.####", "H": "#...##...##...#######...##...##...#",
    "I": ".###...#....#....#....#....#...###.", "J": "..###...#....#....#....#.#..#..##..",
    "K": "#...##..#.#.#..##...#.#..#..#.#...#", "L": "#....#....#....#....#....#....#####",
    "M": "#...###.###.#.##.#.##...##...##...#", "N": "#...##...###..##.#.##..###...##...#",
    "O": ".###.#...##...##...##...##...#.###.", "P": "####.#...##...#####.#....#....#....",
    "Q": ".###.#...##...##...##.#.##..#..##.#", "R": "####.#...##...#####.#.#..#..#.#...#",
    "S": ".#####....#.....###.....#....#####.", "T": "#####..#....#....#....#....#....#..",
    "U": "#...##...##...##...##...##...#.###.", "V": "#...##...##...##...##...#.#.#...#..",
    "W": "#...#" * 3 + "#.#.#" * 3 + ".#.#.", "X": "#...##...#.#.#...#...#.#.#...##...#",
    "Y": "#...##...#.#.#...#....#....#....#..", "Z": "#####....#...#...#...#...#....#####",
    "0": ".###.#...##..###.#.###..##...#.###.", "1": "..#...##....#....#....#....#...###.",
    "2": ".###.#...#....#...#...#...#...#####", "3": "####.....#....#.###.....#....#####.",
    "4": "...#...##..#.#.#..#.#####...#....#.", "5": "######....####.....#....##...#.###.",
    "6": "..##..#...#....####.#...##...#.###.", "7": "#####....#...#...#...#....#....#...",
    "8": ".###.#...##...#.###.#...##...#.###.", "9": ".###.#...##...#.####....#...#..##..",
    ".": "..........................##...##..", "-": "...............#####...............",
    "+": ".......#....#..#####..#....#.......", "%": "##...##..#...#...#...#...#..##...##",
    ",": "....................##....#...#....", ":": ".....##...##........##...##........",
    "(": "...#...#...#....#....#.....#.....#.", ")": ".#.....#.....#....#....#...#...#...",
    "/": "....." + "....#" + "...#." + "..#.." + ".#..." + "#...." + ".....", "'": "..#....#...#.......................",
    "=": "..........#####.....#####..........", "<": "...#...#...#...#.....#.....#.....#.",
    ">": ".#.....#.....#.....#...#...#...#...", " ": "." * 35,
}


def _text(img: np.ndarray, x: int, y: int, s: str, colour=INK, scale: int = 2) -> int:
    """Write s at (x, y) (top left); returns the x after the last character."""
    for ch in s.upper():
        g = _GLYPHS.get(ch, _GLYPHS[" "]).ljust(35, ".")
        for row in range(7):
            for col in range(5):
                if g[row * 5 + col] == "#":
                    y0, x0 = y + row * scale, x + col * scale
                    img[max(0, y0):max(0, y0 + scale), max(0, x0):max(0, x0 + scale)] = colour
        x += 6 * scale
    return x


def _text_width(s: str, scale: int = 2) -> int:
    return len(s) * 6 * scale - scale


# --- what each region shows ------------------------------------------------------------

def _region_values(map_result: dict, view: str, compare: dict | None):
    """Per region in map order: (value in -1..1 or 0..1 along the scale, or None = hatched), outlined,
    plus the scale's (stops, tick labels, unit)."""
    regions = map_result.get("regions", [])
    conf = [r.get("confidence") or 0.0 for r in regions]
    shown = [c >= SHOW_THRESHOLD for c in conf]
    values = [None] * len(regions)
    outline = [False] * len(regions)
    if view == "strength":
        s = [r["strength"] if ok and r.get("strength") is not None else None for r, ok in zip(regions, shown)]
        top = _nice(max([v for v in s if v is not None], default=1.0))
        values = [None if v is None else v / top for v in s]
        return values, outline, SEQUENTIAL, ["0", _fmt(top / 2), _fmt(top)], "%"
    if view == "confidence":
        values = list(conf)
        return values, outline, SEQUENTIAL, ["0", "0.5", "1"], ""
    if view == "delay":
        d = [r["delay_ms"] if ok and r.get("delay_ms") is not None else None for r, ok in zip(regions, shown)]
        known = [abs(v) for v in d if v is not None]
        # Scale from the 90th percentile, so one noisy region can't wash out the rest (it just saturates).
        span = max(10.0, _nice(float(np.percentile(known, 90)) if known else 10.0))
        values = [None if v is None else 0.5 + 0.5 * v / span for v in d]
        return values, outline, DIVERGING, [f"-{_fmt(span)}", "0", f"+{_fmt(span)}"], "MS"
    if view == "symmetry":
        index = {r["id"]: k for k, r in enumerate(regions)}
        for p in map_result.get("symmetry", {}).get("pairs", []):
            ratio = p.get("ratio")
            if ratio is None or ratio <= 0 or p["left"] not in index or p["right"] not in index:
                continue
            octaves = max(-1.0, min(1.0, math.log2(ratio)))  # +1 = left twice as strong
            for rid, sign in ((p["left"], 1), (p["right"], -1)):
                values[index[rid]] = 0.5 + 0.5 * sign * octaves
                outline[index[rid]] = bool(p.get("significant"))
        return values, outline, DIVERGING, ["X0.5", "SAME", "X2"], ""
    if view == "change":
        cmp_ = compare if compare is not None else (map_result.get("baseline") or {}).get("compare")
        by_id = {c["id"]: c for c in (cmp_ or {}).get("regions", [])}
        for k, r in enumerate(regions):
            c = by_id.get(r["id"])
            if c and c.get("change") is not None:
                values[k] = 0.5 + 0.5 * max(-1.0, min(1.0, c["change"] / 0.5))
                outline[k] = bool(c.get("significant"))
        return values, outline, DIVERGING, ["-50%", "0", "+50%"], ""
    raise ValueError(f"unknown view {view!r}; choose from {', '.join(VIEWS)}")


def render_map_png(map_result: dict, out: Path, view: str = "strength", *, compare: dict | None = None,
                   scale: float = 30.0) -> Path:
    """Write a front-view PNG of the map. compare: a baseline.compare() result for view="change"
    (default: map_result["baseline"]["compare"] if present)."""
    from .preview import _write_png
    from .regions_build import exclusion_reasons

    if view not in VIEWS:
        raise ValueError(f"unknown view {view!r}; choose from {', '.join(VIEWS)}")
    face = load_canonical_face()
    regions = load_regions()
    v, tri = face.vertices, face.triangles
    values, outline, stops, ticks, unit = _region_values(map_result, view, compare)
    order = {r["id"]: k for k, r in enumerate(map_result.get("regions", []))}

    pad, header = 24, 64
    lo, hi = v[:, :2].min(axis=0), v[:, :2].max(axis=0)
    face_w, face_h = int((hi[0] - lo[0]) * scale), int((hi[1] - lo[1]) * scale)
    w = max(face_w + 2 * pad, 560)
    h = header + face_h + 172
    x_off = (w - face_w) / 2
    # Mirror view: the face's +x side (the subject's left) goes to the image's left.
    pts = np.column_stack([(hi[0] - v[:, 0]) * scale + x_off, (hi[1] - v[:, 1]) * scale + header])

    # Label every pixel: region index (>= 0), -2 left-out skin, -3 features, -1 background.
    tri_label = np.where(np.isin(exclusion_reasons(face), ["eye", "brow", "lips", "nostril"]), -3, -2)
    index_of = {tuple(sorted(int(i) for i in t)): n for n, t in enumerate(tri)}
    for k, r in enumerate(regions):
        for t in r.triangles:
            tri_label[index_of[tuple(sorted(t))]] = k
    label = np.full((h, w), -1, np.int32)
    for n, t in enumerate(tri):
        for y, x0, x1 in triangle_spans(pts[t[0]], pts[t[1]], pts[t[2]], h, w):
            label[y, x0:x1] = tri_label[n]

    img = np.full((h, w, 3), SURFACE, np.uint8)
    img[label == -2] = LEFT_OUT
    img[label == -3] = FEATURE
    yy, xx = np.mgrid[0:h, 0:w]
    stripes = ((xx + yy) // 3) % 3 == 0  # 45-degree hatching
    for k, r in enumerate(regions):
        mask = label == k
        j = order.get(r.id)
        value = values[j] if j is not None else None
        if value is None:
            img[mask & ~stripes] = HATCH[0]
            img[mask & stripes] = HATCH[1]
        else:
            img[mask] = colour_scale(stops, value)
    # A thin surface-coloured gap between neighbouring regions; a dark
    # 2-pixel ring inside regions whose difference is beyond the noise.
    edge = np.zeros((h, w), bool)
    edge[:, 1:] |= label[:, 1:] != label[:, :-1]
    edge[1:, :] |= label[1:, :] != label[:-1, :]
    img[edge & (label >= 0)] = SURFACE
    ring_ids = [k for k, r in enumerate(regions) if order.get(r.id) is not None and outline[order[r.id]]]
    if ring_ids:
        inner = np.isin(label, ring_ids)
        grown = edge.copy()
        grown[:, 1:] |= edge[:, :-1]
        grown[:, :-1] |= edge[:, 1:]
        grown[1:, :] |= edge[:-1, :]
        grown[:-1, :] |= edge[1:, :]
        img[inner & grown & ~edge] = INK

    # Titles, side labels, colour bar, key.
    title, subtitle = TITLES[view]
    _text(img, pad, 10, title)
    _text(img, pad, 34, subtitle, MUTED)
    y = header + face_h + 8
    _text(img, int(x_off), y, "YOUR LEFT", MUTED)
    _text(img, int(x_off + face_w - _text_width("YOUR RIGHT")), y, "YOUR RIGHT", MUTED)
    bar_x, bar_y, bar_w = pad, y + 30, w - 2 * pad - 70
    for i in range(bar_w):
        img[bar_y:bar_y + 14, bar_x + i] = colour_scale(stops, i / (bar_w - 1))
    for i, tick in enumerate(ticks):
        tx = bar_x + int(i * (bar_w - 1) / (len(ticks) - 1))
        img[bar_y + 14:bar_y + 19, tx] = INK
        lx = min(max(tx - _text_width(tick) // 2, 0), w - _text_width(tick))
        _text(img, lx, bar_y + 22, tick)
    if unit:
        _text(img, bar_x + bar_w + 10, bar_y, unit)
    key_y = bar_y + 46
    sw = (slice(key_y, key_y + 14), slice(pad, pad + 20))
    img[sw] = np.where(stripes[:14, :20, None], HATCH[1], HATCH[0])
    x = _text(img, pad + 28, key_y, "LOW CONFIDENCE", MUTED) + 20
    img[key_y:key_y + 14, x:x + 20] = LEFT_OUT
    x = _text(img, x + 28, key_y, "NOT MEASURED", MUTED)
    if view in ("symmetry", "change"):
        img[key_y + 24:key_y + 38, pad:pad + 20] = INK
        img[key_y + 26:key_y + 36, pad + 2:pad + 18] = colour_scale(stops, 0.5)
        _text(img, pad + 28, key_y + 24, "BEYOND THE NOISE", MUTED)
    footer = _footer(map_result)
    _text(img, pad, h - 20, footer, MUTED)

    out = Path(out)
    _write_png(out, img)
    return out


def _footer(map_result: dict) -> str:
    if map_result.get("status") != "ok":
        return f"WARMING UP: {map_result.get('seconds', 0):.0f} OF {map_result.get('needed', 20):.0f} S"
    if map_result.get("bpm") is None:
        return "NO CLEAR HEARTBEAT FOUND"
    regions = map_result.get("regions", [])
    n = sum((r.get("confidence") or 0) >= SHOW_THRESHOLD for r in regions)
    return f"{map_result['bpm']:.0f} BPM, {map_result['seconds']:.0f} S, {n}/{len(regions)} REGIONS SHOWN"
