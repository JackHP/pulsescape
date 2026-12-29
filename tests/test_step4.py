"""Step 4: patch definitions, the pixel rule, and phone (JS) vs reference (Python) averaging."""

import json
import shutil
import subprocess
from pathlib import Path

import numpy as np
import pytest

from pulsescape.facemesh import load_canonical_face
from pulsescape.patches import PATCHES_FILE, Patch, average_patches, load_patches, row_spans

REPO = Path(__file__).resolve().parent.parent

# MediaPipe face-mesh landmarks of features a skin patch must not cover.
FEATURES = {
    "eyes": [33, 7, 163, 144, 145, 153, 154, 155, 133, 173, 157, 158, 159, 160, 161, 246,
             263, 249, 390, 373, 374, 380, 381, 382, 362, 398, 384, 385, 386, 387, 388, 466],
    "brows": [46, 53, 52, 65, 55, 70, 63, 105, 66, 107, 276, 283, 282, 295, 285, 300, 293, 334, 296, 336],
    "lips": [61, 146, 91, 181, 84, 17, 314, 405, 321, 375, 291, 409, 270, 269, 267, 0, 37, 39, 40, 185],
    "nose": [1, 2, 4, 5, 6, 98, 327, 129, 358, 49, 279, 48, 278, 64, 294, 195, 197, 168],
}
HAIRLINE_ROW = [103, 67, 109, 10, 338, 297, 332]


@pytest.fixture(scope="module")
def face():
    return load_canonical_face()


@pytest.fixture(scope="module")
def patches():
    return load_patches()


def inside(poly: np.ndarray, x: float, y: float) -> bool:
    """Even-odd point-in-polygon test."""
    hit = False
    for (x0, y0), (x1, y1) in zip(poly, np.roll(poly, -1, axis=0)):
        if (y0 <= y) != (y1 <= y) and x < x0 + (y - y0) * (x1 - x0) / (y1 - y0):
            hit = not hit
    return hit


def is_simple(poly: np.ndarray) -> bool:
    def cross(o, a, b):
        return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0])

    n = len(poly)
    for i in range(n):
        for j in range(i + 2, n):
            if i == 0 and j == n - 1:
                continue
            p1, p2, p3, p4 = poly[i], poly[(i + 1) % n], poly[j], poly[(j + 1) % n]
            if cross(p3, p4, p1) * cross(p3, p4, p2) < 0 and cross(p1, p2, p3) * cross(p1, p2, p4) < 0:
                return False
    return True


def area(poly: np.ndarray) -> float:
    x, y = poly[:, 0], poly[:, 1]
    return 0.5 * abs(np.dot(x, np.roll(y, -1)) - np.dot(y, np.roll(x, -1)))


# --- patch definitions, checked on the canonical face ------------------------

def test_ids_unique_and_mirrors_consistent(patches):
    ids = [p.id for p in patches]
    assert len(ids) == len(set(ids)) == 3
    by_id = {p.id: p for p in patches}
    for p in patches:
        assert by_id[by_id[p.mirror].mirror].id == p.id


def test_mirror_patches_are_true_mirror_images(face, patches):
    mirror = face.mirror_map()
    by_id = {p.id: p for p in patches}
    for p in patches:
        mapped = {frozenset((int(mirror[i]), w) for i, w in c) for c in p.corners}
        assert mapped == {frozenset(c) for c in by_id[p.mirror].corners}, p.id


def test_outlines_are_clean_and_big_enough(face, patches):
    for p in patches:
        poly = p.polygon(face.vertices)
        assert is_simple(poly), p.id
        assert area(poly) >= 6.0, f"{p.id}: {area(poly):.1f} cm2"  # thousands of pixels at arm's length


def test_patches_avoid_eyes_brows_lips_nose(face, patches):
    v = face.vertices
    for p in patches:
        poly = p.polygon(v)
        for feature, idx in FEATURES.items():
            hits = [i for i in idx if inside(poly, v[i, 0], v[i, 1])]
            assert not hits, f"{p.id} covers {feature} landmarks {hits}"


def test_forehead_keeps_clear_of_hairline_and_brows(face, patches):
    v = face.vertices
    poly = next(p for p in patches if p.id == "forehead").polygon(v)
    brow_top = v[FEATURES["brows"], 1].max()
    assert poly[:, 1].min() - brow_top >= 0.6  # cm
    # The hairline curves down at the temples: compare each corner with the
    # hairline directly above it.
    hx, hy = v[HAIRLINE_ROW, 0], v[HAIRLINE_ROW, 1]
    order = np.argsort(hx)
    hairline_above = np.interp(poly[:, 0], hx[order], hy[order])
    assert (hairline_above - poly[:, 1]).min() >= 0.6


def test_patches_do_not_overlap(face, patches):
    polys = [p.polygon(face.vertices) for p in patches]
    for i, a in enumerate(polys):
        for b in polys[i + 1:]:
            assert not any(inside(b, x, y) for x, y in a)
            assert not any(inside(a, x, y) for x, y in b)


# --- the pixel rule -----------------------------------------------------------

def square_patch(x0, y0, x1, y1, w, h):
    landmarks = np.array([[x0, y0], [x1, y0], [x1, y1], [x0, y1]]) / [w, h]
    return Patch("sq", tuple(((i, 1.0),) for i in range(4)), "sq"), landmarks


def test_pixel_centre_rule_counts_exactly():
    # Corners on pixel centres 0.5..10.5 -> pixel columns/rows 0..9 -> 100 pixels.
    patch, lm = square_patch(0.5, 0.5, 10.5, 10.5, 20, 20)
    image = np.full((20, 20, 3), 100, np.uint8)
    rgb, clipped, count = average_patches(image, lm, [patch])
    assert count[0] == 100
    np.testing.assert_array_equal(rgb[0], [100, 100, 100])
    assert clipped[0] == 0


def test_average_colour_and_clipping():
    patch, lm = square_patch(0, 0, 10, 10, 10, 10)
    image = np.zeros((10, 10, 3), np.uint8)
    image[:, :] = (200, 120, 90)
    image[:2, :] = (255, 255, 255)  # 20 blown-out pixels
    image[9, :5] = (2, 3, 1)  # 5 crushed-black pixels
    rgb, clipped, count = average_patches(image, lm, [patch])
    assert count[0] == 100
    assert clipped[0] == pytest.approx(0.25)
    expected = (73 * np.array([200, 120, 90]) + 20 * 255 + 5 * np.array([2, 3, 1]) + 2 * np.array([200, 120, 90])) / 100
    np.testing.assert_allclose(rgb[0], expected, rtol=1e-6)


def test_triangle_pixel_count_matches_its_area():
    poly = np.array([[3.2, 2.7], [180.4, 40.1], [60.9, 150.3]])
    n = sum(e - s for _, s, e in row_spans(poly, 200, 200))
    assert n == pytest.approx(area(poly), rel=0.01)


# --- phone (JS) vs reference (Python) -------------------------------------------

def test_phone_and_reference_averages_agree(face, patches, tmp_path):
    if shutil.which("node") is None:
        pytest.skip("node not installed")
    width, height = 720, 1280
    v = face.vertices
    lo, hi = v[:, :2].min(axis=0), v[:, :2].max(axis=0)
    # Canonical face as it would appear in a portrait frame (a bit rotated).
    xy = (v[:, :2] - lo) / (hi - lo).max()
    angle = np.radians(7)
    rot = np.array([[np.cos(angle), -np.sin(angle)], [np.sin(angle), np.cos(angle)]])
    xy = (xy - 0.5) @ rot.T
    landmarks = np.column_stack([0.5 + 0.62 * xy[:, 0], 0.45 - 0.35 * xy[:, 1]])

    inp = tmp_path / "input.json"
    inp.write_text(json.dumps({
        "width": width, "height": height, "landmarks": landmarks.tolist(),
        "patches": json.loads(PATCHES_FILE.read_text(encoding="utf-8")),
    }))
    out = subprocess.run(["node", str(REPO / "tests" / "js_patches.mjs"), str(inp)],
                         capture_output=True, text=True, check=True, cwd=REPO)
    js = json.loads(out.stdout)["results"]

    Y, X = np.mgrid[0:height, 0:width]
    image = np.stack([(X * 7 + Y * 3) % 256, (X * 2 + Y * 5 + 17) % 256, (X ^ Y) % 256], axis=2).astype(np.uint8)
    rgb, clipped, count = average_patches(image, landmarks, patches)

    for k, p in enumerate(patches):
        assert js[k]["count"] == count[k] > 2000, p.id
        np.testing.assert_allclose([js[k]["r"], js[k]["g"], js[k]["b"]], rgb[k], rtol=1e-6)
        assert js[k]["clipped"] == pytest.approx(float(clipped[k]), abs=1e-6)
        assert 0 < clipped[k] < 0.1  # the test image does contain clipped pixels


# --- server side -----------------------------------------------------------------

def test_summary_includes_per_patch_colours(make_frame):
    from pulsescape.timing import RateMonitor

    wall = [0.0]
    monitor = RateMonitor(1.0, clock=lambda: wall[0], patch_ids=["forehead", "cheek_right", "cheek_left"])
    summary = None
    for i in range(31):
        wall[0] = i / 30
        summary = monitor.add(make_frame(i, patches=3)) or summary
    lines = summary.splitlines()
    assert len(lines) == 4
    assert lines[1].strip().startswith("forehead") and "k px" in lines[1] and "clipped  2.0%" in lines[1]
    assert lines[3].strip().startswith("cheek_left")


def test_patch_definitions_are_served_to_the_phone():
    from fastapi.testclient import TestClient

    from pulsescape.app import create_app

    r = TestClient(create_app()).get("/shared/patches.json")
    assert r.status_code == 200 and r.headers["content-type"].startswith("application/json")
    assert [p["id"] for p in r.json()["patches"]] == ["forehead", "cheek_right", "cheek_left"]


def test_server_warns_on_patch_mismatch_and_portrait_blur(monkeypatch, capsys):
    from fastapi.testclient import TestClient

    from pulsescape.app import create_app
    from pulsescape.sources.live import describe_camera_report

    with TestClient(create_app()).websocket_connect("/ws/phone") as ws:
        ws.send_text(json.dumps({"type": "hello", "patches": ["forehead"]}))
        assert ws.receive_json()["type"] == "welcome"
    assert "WARNING: phone patches ['forehead']" in capsys.readouterr().out

    report = {"attempts": [], "after": {"width": 720, "height": 1280, "backgroundBlur": True}}
    assert any("Portrait video effect" in line for line in describe_camera_report(report))
