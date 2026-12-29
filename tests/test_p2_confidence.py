"""Phase 2, step 6: confidence per region (pulsescape/confidence).

Facing and motion come from face-mesh landmarks; here the landmarks are
MediaPipe's canonical face placed in a 720x1280 portrait frame, optionally
turned left/right, so the right answers are known.
"""

import numpy as np
import pytest

from pulsescape.confidence import SHOW_THRESHOLD, face_motion, region_facing, score_regions
from pulsescape.facemesh import load_canonical_face
from pulsescape.signal.maps import compute_map
from tests.test_p2_maps import REGIONS, R, session

FACE = load_canonical_face()
W, H = 720, 1280
X = np.array([r.centre[0] for r in REGIONS])  # < 0: subject's right


def landmarks(yaw_deg=0.0, shift_px=(0.0, 0.0)):
    """(478, 3) landmarks like MediaPipe's for the canonical face, turned by yaw_deg.

    Positive yaw turns the subject's LEFT side away from the camera. The
    camera sees the subject's right on the image's left; y points down;
    z is depth, smaller = closer, in the same scale as x.
    """
    v = FACE.vertices
    a = np.radians(yaw_deg)
    x = v[:, 0] * np.cos(a) + v[:, 2] * np.sin(a)
    z = -v[:, 0] * np.sin(a) + v[:, 2] * np.cos(a)
    k = 420 / 16.0  # face ~420 px wide
    lm = np.zeros((478, 3))
    lm[:468] = np.column_stack([(W / 2 + k * x + shift_px[0]) / W, (0.45 * H - k * v[:, 1] + shift_px[1]) / H,
                                -k * z / W])
    lm[468:] = lm[:10]  # irises: never used
    return lm


def canonical_facing():
    index_of = {tuple(sorted(int(i) for i in t)): n for n, t in enumerate(FACE.triangles)}
    out = []
    for r in REGIONS:
        p = FACE.vertices[FACE.triangles[[index_of[tuple(sorted(t))] for t in r.triangles]]]
        a, b = p[:, 1] - p[:, 0], p[:, 2] - p[:, 0]
        n = np.stack([a[:, 1] * b[:, 2] - a[:, 2] * b[:, 1], a[:, 2] * b[:, 0] - a[:, 0] * b[:, 2],
                      a[:, 0] * b[:, 1] - a[:, 1] * b[:, 0]], axis=1).sum(axis=0)
        out.append(n[2] / np.linalg.norm(n))  # canonical z points at the camera
    return np.array(out)


# --- facing and motion -------------------------------------------------------------------

def test_facing_of_a_frontal_face_matches_the_canonical_model():
    cos = region_facing(landmarks(), REGIONS, W, H)
    assert cos.shape == (R,)
    np.testing.assert_allclose(cos, canonical_facing(), atol=1e-6)
    assert cos.min() > 0.35  # every region faces the camera well enough on a frontal face


def test_turning_the_head_turns_the_far_side_away():
    front = region_facing(landmarks(0), REGIONS, W, H)
    turned = region_facing(landmarks(45), REGIONS, W, H)
    left, right = X > 0, X < 0
    assert np.median(turned[left]) < np.median(front[left]) - 0.3
    assert np.median(turned[right]) > np.median(front[right])
    assert (turned[right] > 0.35).all()  # the near side still faces the camera
    assert (turned[X > 4] < 0.3).all() and (turned[X > 4] < 0.1).mean() > 0.75  # outer far cheek: edge-on
    assert (region_facing(landmarks(60), REGIONS, W, H)[X > 4] < 0.1).all()  # ...or hidden
    # Many frames at once give the same answer per frame.
    both = region_facing(np.stack([landmarks(0), landmarks(45)]), REGIONS, W, H)
    np.testing.assert_allclose(both, np.stack([front, turned]))
    with pytest.raises(ValueError):
        region_facing(landmarks()[:, :2], REGIONS, W, H)  # no depth: can't tell


def test_face_motion_in_pixels_per_frame():
    still = np.stack([landmarks()] * 4)
    moving = np.stack([landmarks(shift_px=(3.0 * i, 4.0 * i)) for i in range(4)])
    m = face_motion(moving, W, H)
    assert np.isnan(m[0]) and m[1:] == pytest.approx([5.0, 5.0, 5.0])
    assert face_motion(still, W, H)[1:] == pytest.approx([0, 0, 0])
    moving[2] = np.nan  # face lost in frame 2: unknown before and after it
    m = face_motion(moving, W, H)
    assert np.isnan(m[2]) and np.isnan(m[3]) and m[1] == pytest.approx(5.0)


# --- the score ---------------------------------------------------------------------------

def test_pure_chance_almost_never_reaches_half_confidence():
    # A region with no pulse: its amplitude/noise follows a Rayleigh distribution.
    z = np.random.default_rng(0).rayleigh(1.0, 200_000)
    s = score_regions(z, np.zeros_like(z), np.full_like(z, 500.0))
    assert (s.confidence >= SHOW_THRESHOLD).mean() < 1e-3


def test_each_problem_lowers_confidence_with_its_reason():
    z = np.full(6, 8.0)
    phase = np.array([0.0, 0.0, 0.0, 0.0, 0.0, np.radians(150)])
    pixels = np.array([800, 30, 800, 800, 800, 800])
    facing = np.array([0.9, 0.9, 0.05, 0.9, 0.9, 0.9])
    clipped = np.array([0.0, 0.0, 0.0, 0.3, 0.0, 0.0])
    s = score_regions(z, phase, pixels, facing=facing, clipped=clipped, motion=0.5)
    assert s.confidence[0] == 1.0 and s.reasons[0] == []
    for k, reason in ((1, "few pixels"), (2, "turned away"), (3, "clipped"), (5, "out of step with the heartbeat")):
        assert s.confidence[k] < SHOW_THRESHOLD and reason in s.reasons[k]
    weak = score_regions(np.array([2.0]), np.array([0.0]), np.array([800]))
    assert weak.confidence[0] == 0 and weak.reasons[0] == ["doesn't follow the heartbeat"]
    moving = score_regions(z, phase * 0, pixels * 0 + 800, motion=6.0)
    assert (moving.confidence == 0).all() and all("moving" in r for r in moving.reasons)
    none = score_regions(None, None, pixels, heartbeat=False)
    assert (none.confidence == 0).all() and all(r[0] == "no heartbeat found" for r in none.reasons)
    # Several moderate problems together can grey a region out: it still says why.
    combo = score_regions(np.array([4.6]), np.array([0.0]), np.array([800]), facing=np.array([0.25]),
                          clipped=np.array([0.1]))
    assert combo.confidence[0] < SHOW_THRESHOLD and len(combo.reasons[0]) >= 2


# --- calibrated on synthetic maps --------------------------------------------------------

def test_half_strength_500_px_regions_pass_and_dead_regions_fail():
    """~500 px regions pulsing at 0.5 (half a forehead) over 30 s land above 0.5;
    regions with no pulse at all land below, in a face that has a heartbeat."""
    dead = np.arange(3, R, 8)
    alive = np.setdiff1d(np.arange(R), dead)
    passed, conf_alive = [], []
    for seed in range(4):
        strength = np.full(R, 0.5)
        strength[dead] = 0.0
        res = compute_map(*session(200 + seed, strength=strength, pixels=500).args(), REGIONS)
        conf = np.array([r["confidence"] for r in res["regions"]])
        passed += list(conf[alive] >= SHOW_THRESHOLD)
        conf_alive += list(conf[alive])
        assert (conf[dead] < SHOW_THRESHOLD).all()
        for r in res["regions"]:
            if r["confidence"] < SHOW_THRESHOLD:
                assert r["reasons"], r["id"]  # a greyed-out region always says why
    assert np.mean(passed) >= 0.98 and np.median(conf_alive) >= 0.9


def test_turned_head_and_movement_reach_the_map():
    s = session(210, pixels=800)
    n = len(s.t_ms)
    cos = region_facing(landmarks(45), REGIONS, W, H)  # head turned 45 degrees: left side away
    res = compute_map(*s.args(), REGIONS, facing=np.tile(cos, (n, 1)))
    away = [r for r, c in zip(res["regions"], cos) if c < 0.2]
    assert len(away) >= 15
    assert all(r["confidence"] < SHOW_THRESHOLD and "turned away" in r["reasons"] for r in away)
    near = [r for r, x in zip(res["regions"], X) if x < -1]
    assert np.mean([r["confidence"] >= SHOW_THRESHOLD for r in near]) > 0.9
    # A turned-away region is not measurable, so it can't make a pair "asymmetric".
    names = {r["id"] for r in away}
    assert not any(p["significant"] for p in res["symmetry"]["pairs"] if p["left"] in names)

    shaky = compute_map(*s.args(), REGIONS, motion=np.full(n, 8.0))
    assert all(r["confidence"] < SHOW_THRESHOLD and "moving" in r["reasons"] for r in shaky["regions"])
    unknown = np.full(n, np.nan)  # motion never known: no penalty, no NaN in the result
    calm = compute_map(*s.args(), REGIONS, motion=unknown, clipped=np.zeros((n, R)))
    assert np.mean([r["confidence"] >= SHOW_THRESHOLD for r in calm["regions"]]) > 0.9
