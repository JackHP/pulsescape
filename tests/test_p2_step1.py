"""Phase 2, step 1: skin regions on the face mesh, and the exact pixel rule."""

import json
import shutil
import subprocess
from collections import defaultdict
from pathlib import Path

import numpy as np
import pytest

from pulsescape.facemesh import load_canonical_face
from pulsescape.regions import REGIONS_FILE, average_regions, label_image, load_regions, triangle_spans
from pulsescape.regions_build import FEATURES, _inside, build

REPO = Path(__file__).resolve().parent.parent


@pytest.fixture(scope="module")
def face():
    return load_canonical_face()


@pytest.fixture(scope="module")
def regions():
    return load_regions()


def portrait_landmarks(face, angle_deg=7.0):
    """The canonical face as it would appear in a 720x1280 portrait frame (a bit rotated)."""
    v = face.vertices
    lo, hi = v[:, :2].min(axis=0), v[:, :2].max(axis=0)
    xy = (v[:, :2] - lo) / (hi - lo).max()
    a = np.radians(angle_deg)
    rot = np.array([[np.cos(a), -np.sin(a)], [np.sin(a), np.cos(a)]])
    xy = (xy - 0.5) @ rot.T
    return np.column_stack([0.5 + 0.62 * xy[:, 0], 0.45 - 0.35 * xy[:, 1]])


# --- the feature outlines are right ------------------------------------------------------

def test_feature_outlines_follow_the_mesh(face):
    edges, uses = set(), defaultdict(int)
    for a, b, c in face.triangles:
        for e in ((a, b), (b, c), (c, a)):
            edges.add(tuple(sorted(e)))
            uses[tuple(sorted(e))] += 1
    for name in ("face_oval", "lips_outer", "lips_inner", "eye_right", "eye_left"):
        loop = FEATURES[name]
        steps = {tuple(sorted(p)) for p in zip(loop, loop[1:] + loop[:1])}
        assert steps <= edges, f"{name}: not all steps are mesh edges"
    outer = {e for e, n in uses.items() if n == 1}
    oval = FEATURES["face_oval"]
    assert {tuple(sorted(p)) for p in zip(oval, oval[1:] + oval[:1])} == outer  # exactly the mesh's edge


def test_features_sit_where_they_should_and_mirror(face):
    v, m = face.vertices, face.mirror_map()
    eye = v[FEATURES["eye_right"]].mean(axis=0)
    brow = v[FEATURES["brow_right"]].mean(axis=0)
    lips = v[FEATURES["lips_outer"]].mean(axis=0)
    assert eye[0] < -2 and brow[0] < -2  # subject's right = negative x
    assert brow[1] > eye[1] > lips[1]  # brow above eye above mouth
    assert abs(lips[0]) < 1e-9
    for right, left in (("eye_right", "eye_left"), ("brow_right", "brow_left")):
        assert m[FEATURES[right]].tolist() == FEATURES[left]


# --- the regions -------------------------------------------------------------------------

def test_regions_file_is_up_to_date():
    data, _ = build()
    assert json.loads(REGIONS_FILE.read_text(encoding="utf-8")) == json.loads(json.dumps(data))


def test_regions_cover_the_skin_once_in_mirror_pairs(face, regions):
    ids = [r.id for r in regions]
    assert len(ids) == len(set(ids)) and 70 <= len(ids) <= 120
    by_id = {r.id: r for r in regions}
    m = face.mirror_map()
    seen = set()
    for r in regions:
        tris = {tuple(sorted(t)) for t in r.triangles}
        assert tris and not (tris & seen), f"{r.id} empty or overlapping"
        seen |= tris
        mirror = by_id[r.mirror]
        assert mirror.mirror == r.id and mirror.side != r.side
        assert {tuple(sorted(m[list(t)].tolist())) for t in r.triangles} == {tuple(sorted(t)) for t in mirror.triangles}
        assert (r.side == "right") == (r.centre[0] < 0)


def test_regions_are_single_pieces(regions):
    for r in regions:
        tris = [tuple(t) for t in r.triangles]
        edge_owner = defaultdict(list)
        for k, (a, b, c) in enumerate(tris):
            for e in ((a, b), (b, c), (c, a)):
                edge_owner[tuple(sorted(e))].append(k)
        reached, stack = {0}, [0]
        while stack:
            k = stack.pop()
            a, b, c = tris[k]
            for e in ((a, b), (b, c), (c, a)):
                for j in edge_owner[tuple(sorted(e))]:
                    if j not in reached:
                        reached.add(j)
                        stack.append(j)
        assert len(reached) == len(tris), f"{r.id} is in separate pieces"


def test_regions_keep_off_eyes_brows_and_lips(face, regions):
    v = face.vertices
    no_touch = set(FEATURES["eye_right"] + FEATURES["eye_left"] + FEATURES["lips_outer"])
    for r in regions:
        for t in r.triangles:
            assert not (set(t) & no_touch), f"{r.id} touches an eye or the lips"
            centre = v[list(t), :2].mean(axis=0)[None]
            for name in ("brow_right", "brow_left", "lips_outer", "eye_right", "eye_left"):
                assert not _inside(v[FEATURES[name], :2], centre)[0], f"{r.id} has a triangle inside {name}"


# --- the pixel rule ----------------------------------------------------------------------

def coverage(triangles, pts, h, w):
    count = np.zeros((h, w), np.int32)
    for a, b, c in triangles:
        for y, x0, x1 in triangle_spans(pts[a], pts[b], pts[c], h, w):
            count[y, x0:x1] += 1
    return count


def test_a_grid_of_triangles_covers_every_pixel_exactly_once():
    """Corners exactly on pixel centres everywhere (every edge is a tie), and
    jittered inside: the 30 x 25 pixels inside the outline, each counted once."""
    rng = np.random.default_rng(0)
    xs, ys = 2.5 + 6.0 * np.arange(6), 1.5 + 5.0 * np.arange(6)
    for jitter in (0.0, 1.7):
        pts = np.array([[x, y] for y in ys for x in xs])
        inner = (pts[:, 0] > xs[0]) & (pts[:, 0] < xs[-1]) & (pts[:, 1] > ys[0]) & (pts[:, 1] < ys[-1])
        pts[inner] += rng.uniform(-jitter, jitter, (inner.sum(), 2))
        tris = []
        for j in range(5):
            for i in range(5):
                a, b, c, d = j * 6 + i, j * 6 + i + 1, (j + 1) * 6 + i, (j + 1) * 6 + i + 1
                tris += [(a, b, d), (a, d, c)]
        count = coverage(tris, pts, 40, 40)
        assert count.max() == 1 and count.sum() == 30 * 25, jitter


def test_region_triangles_never_share_a_pixel(face, regions):
    h, w = 1280, 720
    pts = portrait_landmarks(face) * np.array([w, h])
    tris = [tuple(t) for r in regions for t in r.triangles]
    count = coverage(tris, pts, h, w)
    assert count.max() == 1
    p = pts[np.array(tris)]
    area = 0.5 * np.abs((p[:, 1, 0] - p[:, 0, 0]) * (p[:, 2, 1] - p[:, 0, 1])
                        - (p[:, 1, 1] - p[:, 0, 1]) * (p[:, 2, 0] - p[:, 0, 0]))
    assert count.sum() == pytest.approx(area.sum(), rel=0.002)  # and no holes between neighbours


def test_pixels_exactly_on_a_shared_edge_go_to_one_side():
    # A vertical shared edge through pixel centres (x = 10.5) and a horizontal
    # one through a row's centre line (y = 5.5): each pixel exactly once.
    pts = np.array([[10.5, 0.0], [10.5, 20.0], [2.0, 10.0], [19.0, 10.0], [2.0, 5.5], [19.0, 5.5], [10.5, -3.0]])
    left, right = (0, 1, 2), (1, 0, 3)
    count = coverage([left, right], pts, 30, 30)
    assert count.max() == 1 and count[:, 10].sum() > 0  # column 10's centre is on the edge: it's included once
    above, below = (4, 5, 6), (5, 4, 3)
    count = coverage([above, below], pts, 30, 30)
    assert count.max() == 1 and count[5].sum() > 0


def test_pixel_count_matches_triangle_area():
    pts = np.array([[3.2, 4.7], [210.9, 33.1], [80.4, 190.6]])
    n = sum(x1 - x0 for _, x0, x1 in triangle_spans(pts[0], pts[1], pts[2], 400, 400))
    (ax, ay), (bx, by) = pts[1] - pts[0], pts[2] - pts[0]
    area = 0.5 * abs(ax * by - ay * bx)
    assert n == pytest.approx(area, rel=0.01)


def test_region_averages_and_label_image_agree(face, regions):
    h, w = 1280, 720
    lm = portrait_landmarks(face)
    image = np.full((h, w, 3), (180, 120, 100), np.uint8)
    rgb, clipped, count = average_regions(image, lm, regions)
    assert np.allclose(rgb, [180, 120, 100]) and not clipped.any()
    labels = label_image(lm, regions, w, h)
    assert np.array_equal(np.bincount(labels[labels >= 0], minlength=len(regions)), count)
    assert count.min() > 200  # every region gets real pixels on a face this size


def test_phone_and_reference_region_averages_agree(face, regions, tmp_path):
    if shutil.which("node") is None:
        pytest.skip("node not installed")
    width, height = 720, 1280
    lm = portrait_landmarks(face)
    inp = tmp_path / "input.json"
    inp.write_text(json.dumps({
        "width": width, "height": height, "landmarks": lm.tolist(),
        "regions": json.loads(REGIONS_FILE.read_text(encoding="utf-8")),
    }))
    out = subprocess.run(["node", str(REPO / "tests" / "js_regions.mjs"), str(inp)],
                         capture_output=True, text=True, check=True, cwd=REPO)
    js = json.loads(out.stdout)["results"]

    Y, X = np.mgrid[0:height, 0:width]
    image = np.stack([(X * 7 + Y * 3) % 256, (X * 2 + Y * 5 + 17) % 256, (X ^ Y) % 256], axis=2).astype(np.uint8)
    rgb, clipped, count = average_regions(image, lm, regions)
    for k, r in enumerate(regions):
        assert js[k]["count"] == count[k], r.id  # the very same pixels
        np.testing.assert_allclose([js[k]["r"], js[k]["g"], js[k]["b"]], rgb[k], rtol=1e-6)
        assert js[k]["clipped"] == pytest.approx(float(clipped[k]), abs=1e-6)
