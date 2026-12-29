"""The phone's pulse view (web/phone/pulseface.js): your own face, visibly pumping.

tests/js_pulseface.mjs simulates a face with a KNOWN pulse strength in every
region (plus camera noise and a wandering heart rate), runs the phone's code
on it in node, and prints what came out. The tests here judge it.
"""

import json
import shutil
import subprocess
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[1]
pytestmark = pytest.mark.skipif(shutil.which("node") is None, reason="node not installed")


@pytest.fixture(scope="module")
def r():
    out = subprocess.run(["node", str(REPO / "tests" / "js_pulseface.mjs")], capture_output=True, text=True,
                         cwd=REPO, timeout=300)
    assert out.returncode == 0, out.stderr
    return json.loads(out.stdout)


def test_each_region_pumps_as_strongly_as_its_own_pulse(r):
    k = r["known"]
    # Truth: right side 1, left side 0.5, one dead region (0), one double (2).
    # Noise in the reference pulls every strength down by the same few
    # percent, so absolute values run a little low; the proportions hold.
    right, left = k["sides"]["right"], k["sides"]["left"]  # each side's own measured strength
    assert 0.8 < right["strength"] < 1.1
    assert left["strength"] / right["strength"] == pytest.approx(0.5, abs=0.08)
    assert right["regions"] == left["regions"] == 12
    # What is DRAWN leans a little toward the face's typical strength (more
    # so the less sure a region is), so it is deliberately less extreme.
    assert k["dead"] < 0.3 < k["left"] < 0.6 < k["right"] < 1.1 < k["double"]
    assert k["double"] / k["right"] > 1.4


def test_the_flush_follows_the_real_heartbeat(r):
    k = r["known"]
    assert k["refInStep"] > 0.75  # the beat from the three patches
    assert k["levelInStep"] > 0.65  # what one region is drawn with
    assert k["levelMin"] == 0  # low point of a beat: the face as it is
    assert 0.8 < k["levelMaxOverAmp"] < 2.0  # high point: about 2 x the beat's size x the region's strength


def test_nothing_is_shown_until_a_heartbeat_is_found_and_then_regions_start_sensibly(r):
    k = r["known"]
    assert k["nullsAtStart"] == 60  # 2 s for the filters to settle
    assert 5.5 < k["firstShownAt"] < 9  # then at least 4 s of reference to judge "is this a heartbeat?"
    # The seconds that were judged have already been learned from, so regions start with a rough
    # strength of their own (true values here: 0, 0.5, 1 and 2; average 0.75), none of them wild.
    early = k["earlyStrengths"]
    assert all(0 <= s < 1.8 for s in early)
    assert sum(early) / len(early) == pytest.approx(0.75, abs=0.2)


def test_the_plus_minus_matches_the_scatter_actually_seen(r):
    e = r["errorBars"]  # 30 runs that differ only in their noise
    assert 0.6 < e["sideClaimed"] / e["sideScatter"] < 1.6
    assert 0.6 < e["regionClaimed"] / e["regionScatter"] < 1.6


def test_cooling_one_side_is_picked_up(r):
    c = r["cooling"]  # the left side's pulse drops to 40% at 40 s
    assert c["before"] > 0.8
    assert c["after30s"] < c["after10s"] < c["before"]  # it follows, over ~15 s
    assert c["after30s"] < 0.55
    assert c["after60s"] < 0.55 * c["rightAfter60s"]  # as drawn
    right, left = c["sides"]["right"], c["sides"]["left"]
    assert left["strength"] / right["strength"] == pytest.approx(0.4, abs=0.12)  # as measured
    # ...and by far more than the +/- on the two numbers.
    assert left["strength"] + 3 * left["error"] < right["strength"] - 3 * right["error"]


def test_one_wild_patch_does_not_take_the_beat_with_it(r):
    w = r["wildPatch"]  # one cheek patch swings 5% (a hand over it) from 25 s on
    assert w["refInStep"] > 0.7
    assert w["shownFraction"] > 0.95
    assert w["right"] > 0.6


def test_a_head_movement_pauses_the_picture_and_spoils_nothing(r):
    h = r["headMove"]
    assert h["steadyJustBefore"] == 1
    assert h["pausedWithin"] <= 0.1  # blank within 3 frames
    assert h["maxLevelWhileJumping"] == 0  # no flash
    assert h["backAfter"] < 4
    assert h["rightAfter"] == pytest.approx(h["rightBefore"], abs=0.1)


def test_a_covered_region_is_not_drawn_and_then_fades(r):
    c = r["covered"]  # an ice pack over one region at 30 s
    assert c["before"] > 0.7
    assert c["drawnInFirstSecond"] == 0 and c["knownInFirstSecond"] == 0
    assert c["after10s"] < 0.6 * c["before"]
    assert c["after30s"] < 0.45
    assert c["neighbourAfter"] > 0.7  # the skin next to it carries on


def test_a_region_too_noisy_to_measure_is_drawn_like_the_rest_of_the_face(r):
    """Found in real sessions: ~15 small edge regions have a +/- above 1; undamped they'd be random blotches."""
    n = r["tooNoisy"]
    assert n["error"] > 0.5 and n["everKnown"] is False
    assert n["ownScatter"] > 0.3  # its own number really is all over the place...
    assert n["worstOffCentre"] < 0.25  # ...but what is drawn stays near the face's typical strength
    assert n["drawnFraction"] > 0.9  # and it isn't treated as "disturbed" just for being noisy
    assert 0.8 < n["centre"] < 1.1


@pytest.mark.parametrize("case", ["noiseOnly", "brightnessBob"])
def test_without_a_pulse_nothing_is_shown(r, case):
    """Camera noise alone, and a 2% brightness flicker at heartbeat speed: no fake pulse."""
    assert r[case]["everClear"] is False
    assert r[case]["maxLevel"] == 0
    assert r[case]["maxScore"] < r["clearAbove"]


def test_face_away_briefly_keeps_what_was_learned_long_forgets_it(r):
    f = r["faceAway"]
    assert f["nullWhileAway"]
    assert f["shortBackAfter"] == pytest.approx(2.0, abs=0.1) and f["shortLeft"] == pytest.approx(0.5, abs=0.12)
    # Away 6 s: it may be different skin (or a different person) now.
    assert f["longLeft"] == pytest.approx(1.0, abs=0.01)
    assert f["longClearOnReturn"] is False and f["longLevelOnReturn"] == 0
    # ...and the forgetting is done once, not again on every frame the face stays away (it once was).
    assert f["forgetsWhileAway"] == 1


def test_the_mesh_covers_every_region_and_feathers_its_rim(r):
    m = r["mesh"]
    assert (m["regions"], m["triangles"]) == (84, 418) and m["sides"] == ["left", "right"]
    assert m["maxIndex"] == m["vertices"] - 1 and m["inner"] + m["rim"] == m["vertices"]
    assert m["inner"] > 100 and m["feathers"] == [0.5, 1]
    assert m["flatInner"] == [0.1]  # level 0.001 x gain 100
    assert m["flatRim"] == [0.05]  # half as strong at the rim
    assert m["cap"] == pytest.approx(0.45)  # never hides the face
    assert m["litInside"] > 0 and m["litOutsideRegion"] is False


def test_the_flush_colour_does_not_disturb_the_measurement(r):
    """Blended over skin, the tint must leave the screen's (r + b) / 2 - g light almost unchanged."""
    for t in r["tint"]:
        red, green, blue = t["tint"]
        assert 0 <= blue < green < red <= 255
        assert all(tint < skin for tint, skin in zip(t["tint"], t["skin"]))  # a darker flush
        assert t["worstBalanced"] < 0.15 * t["bloodRed"]  # vs a plain blood-red tint


def test_the_flush_looks_red_not_orange(r):
    """The first version looked orange. Orange = blue taken out more than green."""
    for t in r["tint"]:
        (r0, g0, b0), (r1, g1, b1) = t["skin"], t["shown"]
        assert r1 / g1 > 1.04 * r0 / g0  # redder against green...
        assert r1 / b1 > 1.04 * r0 / b0  # ...and against blue...
        assert g1 / b1 == pytest.approx(g0 / b0, rel=0.01)  # ...with green and blue kept in proportion (no orange shift)


def test_a_clear_heartbeat_is_shown_within_seconds_and_nearly_complete(r):
    """It used to take 12 s, then fade in over 5 more."""
    q = r["quickStart"]
    assert all(at is not None and at <= 8.5 for at in q["at"])  # includes the filters' 2 s of settling
    assert sorted(q["at"])[len(q["at"]) // 2] <= 7.0
    assert min(q["early"]) > 0.5  # a second later the flush is already most of its final size
    assert q["noiseCalls"] == 0  # and judging short stretches must not let camera noise through


def test_the_default_magnification_is_200(r):
    assert r["defaultGain"] == 200


# --- "is it still the face?" (a hand over one cheek) -----

def test_a_hand_is_noticed_and_shown_by_its_own_pulse_not_the_cheeks(r):
    """A hand is skin with a pulse of its own (here 60% of the face's), same colour, 20% brighter."""
    h = r["hand"]
    assert h["markedAfter"] < 1.5  # noticed within a second or so
    assert h["changedCount"] == 4 and h["othersChanged"] is False  # the four regions under it, no others
    assert h["drawnRightAfter"] < 0.25  # what was learned about the cheek is not painted on the hand
    assert 0.3 < h["ownAfter18s"] < 0.8  # measured afresh: the hand's own, weaker pulse (truth ~0.56)
    assert 0.2 < h["drawnAfter18s"] < 0.75  # ...and that is what is drawn: a pulse, but a weaker one


def test_a_hand_does_not_count_as_face(r):
    h = r["hand"]
    assert h["countedRegions"] == 8  # 12 regions on that side, 4 under the hand
    assert h["rightSideDuring"] > 0.8  # so the side's number stays the face's, not dragged down by the hand


def test_when_the_hand_goes_the_cheek_is_measured_afresh(r):
    h = r["hand"]
    assert h["unmarkedAfter"] < 2.5
    assert h["drawnRightAfterRemoval"] < 0.6  # the hand's strength is not painted on the cheek: it fades in again
    assert h["drawnAtEnd"] > 0.7 and h["countedAtEnd"] == 12  # half a minute later: face again, all counted


def test_something_that_stays_30_s_is_accepted_as_how_the_region_looks_now(r):
    s = r["handStays"]
    assert s["stillMarkedAt55"] == 1 and s["markedAt65"] == 0
    assert s["countedAt55"] == 8 and s["countedAt70"] == 12
    assert s["drawnAt62"] == pytest.approx(s["drawnAt59"], abs=0.2)  # what was measured meanwhile is kept
    assert 0.2 < s["ownAt70"] < 0.8


def test_an_ice_pack_is_noticed_and_stays_blank(r):
    p = r["pack"]  # other colour, no pulse
    assert p["marked"] == 1
    assert p["typicalWhileMarked"] < 0.15 and p["drawnWhileMarked"] < 0.4  # (a brief flicker at most)
    assert p["drawnOnceAccepted"] < 0.35


def test_exposure_steps_and_passing_shadows_are_not_coverings(r):
    assert r["exposureStep"]["everChanged"] is False  # the whole face 15% brighter: the camera, not a hand
    assert r["briefShadow"]["everChanged"] is False  # 0.3 s of shadow on one region
