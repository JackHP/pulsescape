"""The believability check in JavaScript (web/engine/believe.js) gives the same numbers as the
Python reference (pulsescape/confidence/believe.py).

Made-up faces whose truth is known are judged by both: every score must agree to 9 decimals and
the verdicts (believed, weakest check, reason, rounded numbers) must be identical. The faces are
chosen so that every check is seen passing and failing: a clear pulse asked at the right and at
wrong rates, a weak pulse, regions dropping out, a face that sways at the asked rate, frames
without a face, uneven frame times, too few frames, rates outside 42-180, an earlier `end`.
"""

import json
import shutil
import subprocess
from pathlib import Path

import numpy as np
import pytest

from pulsescape.confidence import believe
from pulsescape.regions import load_regions
from pulsescape.simulate import canonical_landmarks
from pulsescape.synthetic import region_colours

REPO = Path(__file__).resolve().parent.parent
needs_node = pytest.mark.skipif(shutil.which("node") is None, reason="node not installed")
REGIONS = load_regions()
R = len(REGIONS)
SIDE = [r.side for r in REGIONS]
HEIGHT_ON_FACE = np.array([r.centre[1] for r in REGIONS])
EYES = canonical_landmarks()[list(believe.EYE_POINTS), :2]
ASPECT = 16 / 9
SCORES = ("halves", "colour", "motion", "stability", "harmonic", "coverage", "regions")
CLOSE = 1e-9


# --- made-up faces -----------------------------------------------------------------------------

def made_up(seed=0, seconds=10.5, holes=0.0, **colours):
    """One face: {"t", "rgb", "count", "face", "eyes"} as numpy arrays (synthetic.region_colours)."""
    rng = np.random.default_rng(seed)
    n = int(seconds * 30)
    t_ms = np.arange(n) * 1000 / 30 + rng.normal(0, 1.0, n)
    colours.setdefault("strength", np.ones(R))
    colours.setdefault("pixels", np.full(R, 1000.0))
    rgb = region_colours(t_ms, rng, **colours)
    count = np.full((n, R), 1000.0)
    if holes:  # regions not measured in some frames, as when part of the face leaves the picture
        gone = rng.random((n, R)) < holes
        rgb[gone], count[gone] = np.nan, 0
    return {"t": t_ms / 1000, "rgb": rgb, "count": count, "face": np.ones(n, bool),
            "eyes": np.repeat(EYES[None], n, axis=0).copy()}


def clear_pulse():
    return made_up(0, seconds=14, bpm=72)


def weak_pulse():
    return made_up(1, bpm=72, strength=np.full(R, 0.25))  # a 0.1% pulse, as on a real face


def regions_dropping_out():
    d = made_up(2, bpm=72, holes=0.3)
    d["rgb"][:, 3], d["count"][:, 3] = np.nan, 0  # a region that is never measured
    d["rgb"][:, 7] = 0.0  # a region without any colour: it has no "usual colour" to compare with
    d["count"][::2, 11] = 0  # colours sent, but no pixels behind them
    d["rgb"][1::3, 15, 2] = np.nan  # one colour of a region missing
    d["count"][5::7, 20] = np.nan
    d["rgb"][:260, 30], d["count"][:260, 30] = np.nan, 0  # measured too rarely to count
    return d


def swaying_at_72():
    d = made_up(3, bpm=72)  # the picture shakes exactly at the "pulse"
    d["eyes"][:, :, 0] += 0.02 * np.sin(2 * np.pi * 72 / 60 * d["t"])[:, None]
    d["eyes"][:, :, 1] += 0.004 * np.sin(2 * np.pi * 0.3 * d["t"])[:, None]
    return d


def frames_without_a_face():
    d = made_up(4, bpm=72)
    lost = np.zeros(len(d["t"]), bool)
    lost[100:150] = True  # the face is gone for a while: nothing is sent for it
    d["face"][lost], d["eyes"][lost], d["rgb"][lost], d["count"][lost] = False, np.nan, np.nan, 0
    d["face"][200:260:7] = False  # no face found, though numbers came along: they must not count
    d["eyes"][270:280] = np.nan  # a face, but broken eye corners
    d["eyes"][290, 2] = d["eyes"][290, 0] = d["eyes"][290, 1] = d["eyes"][290, 3]  # eyes on one point
    return d


def uneven_frame_times():
    d = made_up(5, seconds=11, bpm=72)
    rng = np.random.default_rng(50)
    keep = rng.random(len(d["t"])) > 0.25  # a quarter of the frames dropped
    keep[120:140] = False  # and a gap of two thirds of a second
    d = {k: v[keep] for k, v in d.items()}
    d["t"][60] = d["t"][59]  # two frames with one time
    d["t"][200:203] = d["t"][200] + np.array([0.0, 0.001, 0.002])  # a burst
    return d


def too_few_frames():
    return made_up(6, seconds=1.5, bpm=72)


def a_short_clip():
    return made_up(12, seconds=3.5, bpm=72)  # enough frames to judge, but most of the 10 s is empty


def flicker_of_the_light():
    d = made_up(7, strength=np.zeros(R), bob_bpm=72, bob=0.01)  # no pulse: the brightness goes up and down
    d["eyes"][:] = np.nan  # and no eye corners at all
    return d


def one_side_only():
    return made_up(8, bpm=72, strength=np.array([1.0 if s == "left" else 0.0 for s in SIDE]))


def scattered_patches_only():
    pulsing = np.random.default_rng(130).random(R) < 0.4  # under half of the regions, all over the face
    return made_up(13, bpm=72, strength=pulsing.astype(float))


def head_turning_upside_down():
    d = made_up(9, bpm=72)
    # The line between the eyes turns through "straight left", where its angle jumps from +180
    # to -180 degrees, back and forth, with a wobble at the pulse's rate.
    angle = np.pi + 0.3 * np.sin(2 * np.pi * 0.2 * d["t"]) + 0.01 * np.sin(2 * np.pi * 72 / 60 * d["t"])
    centre = EYES.mean(axis=0)
    offset = (EYES - centre) * np.array([1.0, ASPECT])
    cos, sin = np.cos(angle)[:, None], np.sin(angle)[:, None]
    d["eyes"][:, :, 0] = centre[0] + cos * offset[:, 0] - sin * offset[:, 1]
    d["eyes"][:, :, 1] = centre[1] + (sin * offset[:, 0] + cos * offset[:, 1]) / ASPECT
    return d


def noise_only():
    d = made_up(10, strength=np.zeros(R), pixels=np.full(R, 60.0))
    d["eyes"] += np.random.default_rng(11).normal(0, 0.002, d["eyes"].shape)  # a jittery picture
    return d


# name: (the face, the rates asked [(bpm, seconds before the last frame that the window ends, or None)])
CASES = {
    "a clear pulse": (clear_pulse, [(72, None), (95, None), (71.3, None), (60, None), (144, None), (42, None),
                                    (180, None), (90, None), (72, 2.5), (72.0, 0.0), (72, 12.9), (72, 20.0),
                                    (200, None), (30, None), (41.999, None), (None, None)]),
    "a weak pulse": (weak_pulse, [(72, None), (36 * 2.0, 0.3)]),
    "regions dropping out": (regions_dropping_out, [(72, None), (95, None)]),
    "a face that sways at 72": (swaying_at_72, [(72, None), (110, None)]),
    "frames without a face": (frames_without_a_face, [(72, None), (72, 1.0)]),
    "uneven frame times": (uneven_frame_times, [(72, None), (72, 0.7)]),
    "too few frames": (too_few_frames, [(72, None), (200, None)]),
    "a short clip": (a_short_clip, [(72, None)]),
    "a flicker of the light, no eyes": (flicker_of_the_light, [(72, None)]),
    "a pulse on one side only": (one_side_only, [(72, None)]),
    "a pulse on scattered patches only": (scattered_patches_only, [(72, None)]),
    "a head turning upside down": (head_turning_upside_down, [(72, None)]),
    "noise only": (noise_only, [(72, None), (53.7, None)]),
}


# --- both sides ----------------------------------------------------------------------------------

def flat(array):
    """A numpy array as a flat list for JSON, None where it holds NaN."""
    values = np.asarray(array, np.float64).ravel()
    out = values.astype(object)
    out[~np.isfinite(values)] = None
    return out.tolist()


def run_node(cases, folder):
    path = folder / "believe_cases.json"
    path.write_text(json.dumps(cases, allow_nan=False), encoding="utf-8")
    out = subprocess.run(["node", str(REPO / "tests" / "js_engine_believe.mjs"), str(path)], capture_output=True,
                         text=True, check=True, cwd=REPO, encoding="utf-8")
    path.unlink()  # megabytes of numbers: not worth keeping among pytest's temporary folders
    return json.loads(out.stdout)


@pytest.fixture(scope="module")
def both(tmp_path_factory):
    """{case name: [(python scores, python verdict, js answer) per rate asked]} and the JS constants."""
    python, for_node = {}, []
    for name, (build, asks) in CASES.items():
        d = build()
        ends = [None if back is None else float(d["t"][-1] - back) for _, back in asks]
        answers = []
        for (bpm, _), end in zip(asks, ends):
            with np.errstate(invalid="ignore", divide="ignore"):
                scores = believe.evidence(d["t"], d["rgb"], d["count"], d["face"], d["eyes"], bpm, side=SIDE,
                                          centre_y=HEIGHT_ON_FACE, aspect=ASPECT, end=end)
            answers.append((scores, believe.verdict(scores, bpm)))
        python[name] = answers
        for_node.append({"n": len(d["t"]), "r": R, "t": flat(d["t"]), "rgb": flat(d["rgb"]), "count": flat(d["count"]),
                         "face": [int(f) for f in d["face"]], "eyes": flat(d["eyes"]), "side": SIDE,
                         "centreY": flat(HEIGHT_ON_FACE), "aspect": ASPECT,
                         "asks": [{"bpm": bpm, "end": end} for (bpm, _), end in zip(asks, ends)]})
    js = run_node(for_node, tmp_path_factory.mktemp("engine_believe"))
    paired = {name: [(scores, verdict, answer) for (scores, verdict), answer in zip(python[name], js_answers, strict=True)]
              for name, js_answers in zip(CASES, js["answers"], strict=True)}
    return paired, js["constants"]


# --- the checks ------------------------------------------------------------------------------------

@needs_node
@pytest.mark.parametrize("name", CASES)
def test_javascript_and_python_give_the_same_scores_and_verdict(both, name):
    for (bpm, back), (scores, verdict, js) in zip(CASES[name][1], both[0][name], strict=True):
        where = f"{name}, asked {bpm}, window ending {back} s before the last frame"
        assert js["verdict"] == verdict, where
        assert js["confidence"] == pytest.approx(believe.confidence(scores), abs=CLOSE), where
        if scores is None:
            assert js["scores"] is None, where
            continue
        assert set(js["scores"]) == set(scores), where
        for key in SCORES:
            assert js["scores"][key] == pytest.approx(scores[key], abs=CLOSE), f"{where}: {key}"
        assert js["scores"]["measured_frames"] == scores["measured_frames"], where
        assert js["scores"]["supporting_regions"] == scores["supporting_regions"], where
        assert js["scores"]["measured_fraction"] == pytest.approx(scores["measured_fraction"], abs=1e-12), where


@needs_node
def test_the_made_up_faces_show_every_check_passing_and_failing(both):
    # Agreement only means something where the maths is really exercised: each score must come out
    # both high and low somewhere, some rates must be believed and some not, and "nothing to judge"
    # must occur for each of its reasons.
    answers = [a for case in both[0].values() for a in case]
    judged = [scores for scores, _, _ in answers if scores is not None]
    for key in SCORES:
        values = [s[key] for s in judged]
        assert min(values) < 0.3 and max(values) > 0.8, key
    verdicts = [v for _, v, _ in answers]
    assert {v["believed"] for v in verdicts} == {True, False}
    assert {v["reason"] for v in verdicts} >= {None, believe.TOO_LITTLE, believe.OUT_OF_RANGE}
    assert {v["weakest"] for v in verdicts} >= {"colour", "regions", "motion", "coverage"}
    clear = both[0]["a clear pulse"]
    assert clear[0][1]["believed"] and not clear[1][1]["believed"]  # at its own rate only
    assert clear[8][0] is not None and clear[8][0] != clear[0][0]  # an earlier `end` is another window
    assert [a[0] for a in clear[10:]] == [None] * 6  # too little before `end`, out of range, no rate
    assert both[0]["a flicker of the light, no eyes"][0][0]["motion"] == 0.5  # no eyes: movement unknown


@needs_node
def test_the_words_and_limits_are_the_same(both):
    assert both[1] == {
        "WINDOW_S": believe.WINDOW_S, "MIN_BPM": believe.MIN_BPM, "MAX_BPM": believe.MAX_BPM,
        "BELIEVED_FROM": believe.BELIEVED_FROM, "EYE_POINTS": list(believe.EYE_POINTS),
        "REASONS": believe.REASONS, "TOO_LITTLE": believe.TOO_LITTLE, "OUT_OF_RANGE": believe.OUT_OF_RANGE,
    }
    assert list(both[1]["REASONS"]) == list(believe.REASONS)  # in the same order too


@needs_node
def test_scores_become_the_same_confidence_words_and_rounded_numbers(tmp_path):
    # Ready-made scores, without any face: the multiplying, the weakest check, the yes/no at 0.5
    # and the rounding to 2 decimals (Python rounds an exact half to the even digit: 0.125 -> 0.12).
    rng = np.random.default_rng(0)
    halfway = [0.125, 0.375, 0.625, 0.875, 0.005, 0.015, 0.025, 0.035, 0.045, 0.115, 0.285, 0.295, 0.495, 0.505,
               0.555, 0.575, 0.995, 0.0, 0.5, 1.0]
    tables = [dict(zip(SCORES, row)) for row in rng.random((300, 7)).tolist()]
    tables += [dict(zip(SCORES, row)) for row in (0.7 + 0.3 * rng.random((300, 7))).tolist()]  # mostly believed
    tables += [dict.fromkeys(SCORES, value) for value in halfway]
    tables += [dict(zip(SCORES, np.roll(halfway[:7], k).tolist())) for k in range(7)]
    tables += [{**dict.fromkeys(SCORES, 1.0), "stability": 0.0}, {**dict.fromkeys(SCORES, 0.6), "regions": 0.6 - 1e-12}]
    answers = run_node([{"scores": tables, "bpm": 72}, {"scores": [None], "bpm": 72}, {"scores": [None], "bpm": 181},
                        {"scores": [None], "bpm": None}], tmp_path)["answers"]
    for scores, js in zip(tables, answers[0], strict=True):
        assert js["confidence"] == pytest.approx(believe.confidence(scores), abs=1e-12), scores
        assert js["verdict"] == believe.verdict(scores, 72), scores
    believed = [js["verdict"]["believed"] for js in answers[0]]
    assert 100 < sum(believed) < len(believed) - 100
    for bpm, js in zip((72, 181, None), answers[1:], strict=True):
        assert js == [{"confidence": 0.0, "verdict": believe.verdict(None, bpm)}]
