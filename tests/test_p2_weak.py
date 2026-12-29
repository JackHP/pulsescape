"""The "weak" mark: a region measured well that pulses less than the rest of this face.

It changes what the display claims (blue, "pulses less than the rest", in
place of the hatch for "measured, not trusted"), so the rule
(signal/maps.py weaker_than_the_rest) is pinned down here: first on
hand-made numbers, one case per clause, then on a synthetic face.
"""

import json

import numpy as np
import pytest
from fastapi.testclient import TestClient

from pulsescape import baseline, config
from pulsescape.app import create_app
from pulsescape.confidence.score import RegionScores
from pulsescape.signal.maps import WEAK_Z, compute_map, weaker_than_the_rest
from pulsescape.synthetic import demo_pattern
from tests.test_p2_maps import REGIONS, R, field, session

# --- the rule on hand-made numbers --------------------------------------------------------
# Twelve regions. The first eight are trusted and pulse at 0.20 (so "typical" is 0.20);
# the last four are not trusted, and each test sets them up differently.

N = 12
TRUSTED = np.arange(N) < 8


def rule(amp, err, *, quality=1.0, phase_deg=0.0, trusted=TRUSTED):
    """weaker_than_the_rest for regions 8..11 measuring `amp` +- `err` (numbers or 4 values)."""
    a = np.full(N, 0.20)
    e = np.full(N, 0.02)
    a[8:], e[8:] = amp, err
    q = np.ones(N)
    q[8:] = quality
    phase = np.zeros(N)
    phase[8:] = np.radians(phase_deg)
    strength = np.sqrt(np.maximum(a**2 - 2 * e**2, 0.0))  # as maps.py: the expected noise taken off
    scores = RegionScores(np.where(trusted, 0.9, 0.1), q, [[] for _ in range(N)])
    return weaker_than_the_rest(a, e, strength, a / e, phase, scores)


def test_a_quiet_region_with_little_pulse_is_weak_and_trusted_regions_never_are():
    weak = rule(0.03, 0.02)  # 0.03 + 3 x 0.02 = 0.09, far below the typical 0.20
    assert weak[8:].all() and not weak[:8].any()


def test_a_noisy_region_is_not_weak_however_little_it_measured():
    # 3 noise widths alone reach the typical strength: a typical pulse could hide in this noise
    assert not rule(0.0, 0.07)[8:].any()
    assert not rule(0.05, 0.06)[8:].any()


def test_the_line_is_three_noise_widths_below_typical():
    typical = float(np.sqrt(0.20**2 - 2 * 0.02**2))  # what the map reports for the trusted regions
    just_under = (typical - 0.001) - WEAK_Z * 0.03
    just_over = (typical + 0.001) - WEAK_Z * 0.03
    assert rule(just_under, 0.03)[8:].all()
    assert not rule(just_over, 0.03)[8:].any()


def test_poor_measuring_conditions_are_never_weak():
    assert not rule(0.03, 0.02, quality=0.85)[8:].any()  # few pixels, turned away, moving, clipped...
    assert rule(0.03, 0.02, quality=0.95)[8:].all()


def test_a_clear_swing_out_of_step_is_not_weak():
    # 0.08 +- 0.02 is 4 noise widths: a real swing. A third of a beat off, it is shine or movement.
    assert not rule(0.08, 0.02, phase_deg=120)[8:].any()
    assert rule(0.08, 0.02, phase_deg=30)[8:].all()
    # under 4 noise widths the phase is mostly noise and says nothing either way
    assert rule(0.06, 0.02, phase_deg=170)[8:].all()


def test_typical_needs_a_third_of_the_face_trusted():
    few = np.arange(N) < 3  # 3 of 12 trusted: the median of a lucky few is not "typical"
    assert not rule(0.03, 0.02, trusted=few).any()
    third = np.arange(N) < 4
    assert rule(0.03, 0.02, trusted=third)[8:].all()


# --- on a synthetic face ------------------------------------------------------------------

DEAD = np.arange(0, R, 9)  # 10 regions with no pulse at all, spread over the face


def dead_face(seed, pixels=800):
    s0, _ = demo_pattern(REGIONS)
    strength = s0.copy()
    strength[DEAD] = 0.0
    return compute_map(*session(seed, strength=strength, pixels=pixels).args(), REGIONS)


def test_regions_with_no_pulse_are_marked_weak_and_keep_their_low_confidence():
    """800 px per region (like a real face's), 30 s: every dead region is marked in all 5 maps."""
    for seed in range(5):
        res = dead_face(900 + seed)
        for k in DEAD:
            r = res["regions"][k]
            assert r["weak"] is True
            assert r["confidence"] < 0.5 and "doesn't follow the heartbeat" in r["reasons"] and r["beat"] is None
        # ...and a trusted region is never marked
        assert not any(r["weak"] and r["confidence"] >= 0.5 for r in res["regions"])


def test_a_face_pulsing_evenly_is_rarely_marked():
    """Every region pulses alike (0.2%), 400 px each: noise alone leaves a few regions
    untrusted in each map. They must not be called weaker than the rest: 3 noise widths
    allow about 1 chance mark in 800 regions (achieved: see the assert)."""
    marked = untrusted = 0
    for seed in range(10):
        res = compute_map(*session(950 + seed, strength=np.full(R, 0.5), pixels=400).args(), REGIONS)
        assert res["bpm"] is not None
        marked += sum(r["weak"] for r in res["regions"])
        untrusted += sum(r["confidence"] < 0.5 for r in res["regions"])
    assert marked <= 3, f"{marked} of {10 * R} regions marked weak on an even face ({untrusted} untrusted)"


def test_no_heartbeat_or_warming_up_marks_nothing():
    for res in (compute_map(*session(970, strength=np.zeros(R)).args(), REGIONS),
                compute_map(*session(971, seconds=5).args(), REGIONS)):
        assert not any(r["weak"] for r in res["regions"])
        json.dumps(res, allow_nan=False)


# --- the comparison with a baseline includes weak regions ----------------------------------

@pytest.fixture()
def baselines_dir(tmp_path, monkeypatch):
    root = tmp_path / "baselines"
    monkeypatch.setattr(config, "BASELINES_DIR", root)
    return root


def test_a_region_that_lost_its_pulse_shows_as_a_change(baselines_dir):
    before = compute_map(*session(980, pixels=800).args(), REGIONS)
    now = dead_face(981)
    result = baseline.compare(now, before)
    for k in DEAD:
        entry = result["regions"][k]
        assert entry["significant"] and entry["change"] < -0.7, entry
    # Without the mark (a map saved before it existed) such a region is left out, as before.
    old = json.loads(json.dumps(now))
    for r in old["regions"]:
        del r["weak"]
    assert all(baseline.compare(old, before)["regions"][k]["change"] is None for k in DEAD)
    # The baseline's side still has to be confident: nothing to divide by otherwise.
    assert all(baseline.compare(before, now)["regions"][k]["change"] is None for k in DEAD)


def test_the_saved_baseline_keeps_the_mark_and_the_server_hands_it_out(baselines_dir):
    now = dead_face(982)
    baseline.save_baseline(now, "after ice")
    client = TestClient(create_app())
    got = client.get("/api/baselines/after ice")
    assert got.status_code == 200
    saved = got.json()
    assert saved["name"] == "after ice" and saved["map"]["bpm"] == now["bpm"]
    assert [r["weak"] for r in saved["map"]["regions"]] == [r["weak"] for r in now["regions"]]
    assert field(saved["map"], "strength").shape == (R,)
    assert client.get("/api/baselines/never saved").status_code == 404
    assert client.get("/api/baselines/..%5Csecret").status_code in (400, 404)  # not a plain name: refused
