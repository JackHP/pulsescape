"""The rate tracker in the phone's browser gives the same numbers as the server's.

web/engine/clean.js and web/engine/track.js are the JavaScript twins of
pulsescape/signal/clean.py and pulsescape/signal/track.py (the live path).
Here both run on the same made-up faces (the Python directly, the JavaScript
in Node through tests/js_engine_track.mjs) and every stage is compared: the
cleaned trace and its weights, the signal on the even grid, the evidence
map, the belief, and the rate with its sureness.

The two cannot agree to the last digit: the Python adds long sums in the
order its maths library likes, the JavaScript one after the other. The
differences are a millionth of a millionth of the numbers' size; the limits
below leave room and still catch any real difference in the method.
"""

import json
import shutil
import subprocess
from pathlib import Path

import numpy as np
import pytest

from pulsescape.regions import load_regions
from pulsescape.signal import clean, track
from pulsescape.simulate import canonical_landmarks
from pulsescape.synthetic import region_colours

REPO = Path(__file__).resolve().parent.parent
needs_node = pytest.mark.skipif(shutil.which("node") is None, reason="node not installed")
pytestmark = needs_node
R = len(load_regions())
MOVE = track.face_movement(canonical_landmarks())
# The JavaScript's names for track.P's entries.
JS_NAMES = {"window_s": "windowS", "step_s": "stepS", "min_fraction": "minFraction", "harmonic": "harmonic",
            "beta": "beta", "walk_bpm": "walkBpm", "jump": "jump", "max_coast_s": "maxCoastS", "sway_ref": "swayRef"}

# Largest difference allowed, as a share of the size of the Python's numbers (rate and
# sureness: in their own units, a minute and 0..1).
LIMITS = {
    "trace": 1e-9, "weight": 1e-9,  # clean.js
    "signal": 1e-8, "gridMeasured": 0.0, "movement": 1e-8,  # on the even grid, band-passed
    "times": 1e-12, "windowWeight": 1e-9, "eLast": 1e-7, "eMiddle": 1e-7, "swayLast": 1e-7, "swayMiddle": 1e-7,
    "beliefLast": 1e-7,
    "bpm": 1e-6, "confidence": 1e-6, "settled": 1e-6, "sway": 1e-6,  # follow's answer ("measured" too)
}


# --- made-up faces ----------------------------------------------------------------------------------------

def made_up(seconds, seed, t_ms=None, regions=R, holes=0.0, steps_every_s=None, **colours):
    """Region colours of a made-up face, as tests/test_track.py makes them: times (s), rgb
    (N, regions, 3), count (N, regions). Colours rounded to 3 decimals (it keeps the file for
    Node small; both sides get the same rounded numbers)."""
    rng = np.random.default_rng(seed)
    if t_ms is None:
        n = int(seconds * 30)
        t_ms = np.arange(n) * 1000 / 30 + rng.normal(0, 1.0, n)
    n = len(t_ms)
    colours.setdefault("strength", np.full(regions, 0.5))  # a 0.2% pulse
    colours.setdefault("pixels", np.full(regions, 1000.0))
    rgb = region_colours(t_ms, rng, **colours)
    if steps_every_s:  # the whole picture gets 5% brighter or darker in one frame, again and again
        rgb *= np.where((t_ms / 1000 // steps_every_s) % 2 == 0, 1.0, 1.05)[:, None, None]
    count = np.full((n, regions), 1000.0)
    if holes:
        gone = rng.random((n, regions)) < holes
        rgb[gone], count[gone] = np.nan, 0
    return t_ms / 1000, np.round(rgb, 3), count


def wobbly(t, seed):
    """Where the face is in each frame (track.face_movement's four numbers): the canonical face,
    drifting and trembling a little as a real one does."""
    rng = np.random.default_rng(seed)
    move = np.repeat(MOVE[None], len(t), axis=0).copy()
    move[:, 0] += MOVE[2] * (0.01 * np.sin(2 * np.pi * 0.21 * t) + rng.normal(0, 0.002, len(t)))
    move[:, 1] += MOVE[2] * (0.008 * np.sin(2 * np.pi * 1.1 * t + 1) + rng.normal(0, 0.002, len(t)))
    move[:, 2] *= 1 + 0.01 * np.sin(2 * np.pi * 0.33 * t) + rng.normal(0, 0.002, len(t))
    move[:, 3] += 0.01 * np.sin(2 * np.pi * 1.7 * t) + rng.normal(0, 0.002, len(t))
    return move


def case(name, t, rgb, count, move=None, face=None, p=None):
    """One case for both sides, by the rules of livebelief.py: a frame without a face has no
    colours and no face position; usable = a face and at least half of the regions measured."""
    n = len(t)
    face = np.ones(n, bool) if face is None else face
    move = np.repeat(MOVE[None], n, axis=0) if move is None else move
    rgb, count, move = rgb.copy(), count.copy(), move.copy()
    rgb[~face], count[~face], move[~face] = np.nan, 0, np.nan
    usable = face & ((count > 0).mean(axis=1) >= track.P["min_fraction"])
    return {"kind": "follow", "name": name, "t": t, "rgb": rgb, "count": count, "face": face, "usable": usable,
            "move": move, "aspect": 16 / 9, "p": p}


def without(t, rgb, count, *gaps):
    """The same frames with those between each (from, to) seconds left out."""
    keep = np.ones(len(t), bool)
    for a, b in gaps:
        keep &= ~((t >= a) & (t < b))
    return t[keep], rgb[keep], count[keep]


def follow_cases():
    out = []
    # 60 s with a clear pulse; the face does not move at all (the tests/test_track.py setup).
    out.append(case("clear pulse, 60 s", *made_up(60, 0, bpm=72)))

    t, rgb, count = made_up(30, 1, bpm=63, strength=np.full(R, 0.08), pixels=np.full(R, 300.0))
    out.append(case("weak pulse", t, rgb, count, wobbly(t, 1)))

    # Uneven frame times: frames dropped here and there (a gap of 2 or 3 frame times), every
    # frame up to a few ms early or late.
    rng = np.random.default_rng(2)
    steps = rng.choice([1000 / 30, 2000 / 30, 3000 / 30], 30 * 26, p=[0.8, 0.15, 0.05]) + rng.normal(0, 3.0, 30 * 26)
    t_ms = np.cumsum(steps)
    t, rgb, count = made_up(None, 2, t_ms=t_ms[t_ms < 30_000], bpm=88)
    out.append(case("uneven frame times", t, rgb, count, wobbly(t, 2)))

    # Regions dropping out: a third of all measurements at random, six regions never there,
    # ten gone for 12 s, moments with nothing at all or with one region only, half-measured
    # entries (pixels but a broken colour, a colour but no pixels), and the light stepping.
    t, rgb, count = made_up(30, 3, bpm=66, holes=0.33, steps_every_s=3.0)
    rgb[:, 5:11], count[:, 5:11] = np.nan, 0
    rgb[240:600, 30:40], count[240:600, 30:40] = np.nan, 0
    rgb[100:104], count[100:104] = np.nan, 0
    rgb[400:403, 1:], count[400:403, 1:] = np.nan, 0
    rgb[50, 0, 1], rgb[51, 1, 0], rgb[52, 2, 2], count[53, 3], count[54, 4] = np.nan, 0.0, -1.0, 0, np.nan
    rgb[700:730, 40:], count[700:730, 40:] = np.nan, 0  # under half of the regions: frames not "usable"
    out.append(case("regions dropping out", t, rgb, count, wobbly(t, 3)))

    # Gaps without frames: 1.1 s, 3.5 s, and a stretch of 1.2 s between two gaps (too short to use).
    t, rgb, count = without(*made_up(40, 4, bpm=95), (12.0, 13.1), (25.0, 28.5), (29.7, 30.4))
    out.append(case("a gap of a second without frames", t, rgb, count, wobbly(t, 4)))

    # The face goes left-right by 6% of its width at the pulse's own rate.
    t, rgb, count = made_up(25, 5, bpm=72)
    move = wobbly(t, 5)
    move[:, 0] += 0.06 * MOVE[2] * np.sin(2 * np.pi * 72 / 60 * t)
    out.append(case("a face swaying at the rate", t, rgb, count, move))

    # Frames without a face: 2.5 s in one piece, single frames now and then, the last 0.4 s;
    # and one frame with a face whose position is broken.
    t, rgb, count = made_up(30, 6, bpm=110)
    face = np.ones(len(t), bool)
    face[420:495], face[::97], face[-12:] = False, False, False
    move = wobbly(t, 6)
    move[200, 3] = np.nan
    out.append(case("frames without a face", t, rgb, count, move, face))

    t, rgb, count = made_up(5, 7, bpm=80)
    out.append(case("short clip, 5 s", t, rgb, count, wobbly(t, 7)))
    t, rgb, count = made_up(2, 8)
    out.append(case("too short, 2 s", t, rgb, count, wobbly(t, 8)))

    # Nothing measured for the last 12 s (longer than the tracker keeps a rate), and nothing at all.
    t, rgb, count = made_up(25, 9)
    rgb[-12 * 30:], count[-12 * 30:] = np.nan, 0
    out.append(case("lost for the last 12 s", t, rgb, count, wobbly(t, 9)))
    out.append(case("nothing measured", t[:150], np.full_like(rgb[:150], np.nan), np.zeros_like(count[:150]), wobbly(t[:150], 9)))

    # Another number of regions, and other settings than track.P's.
    t, rgb, count = made_up(20, 10, regions=12, bpm=58, holes=0.1)
    out.append(case("12 regions", t, rgb, count, wobbly(t, 10)))
    t, rgb, count = made_up(20, 11, regions=30, bpm=125)
    out.append(case("other settings", t, rgb, count, wobbly(t, 11),
                    p={"window_s": 8.0, "step_s": 1.0, "harmonic": 0.3, "beta": 1.5, "walk_bpm": 2.5, "jump": 0.05,
                       "sway_ref": 3.0}))
    return out


# --- the two sides ----------------------------------------------------------------------------------------

def python_side(c):
    """What the Python gives for a "follow" case: the same entries as tests/js_engine_track.mjs prints."""
    t = c["t"]
    trace, weight = clean.clean_trace(t, c["rgb"], c["count"])
    out = {"trace": trace, "weight": weight,
           "follow": track.follow(t, trace, weight, c["face"], c["usable"], c["move"], c["aspect"], c["p"])}
    t0 = t - t[0]
    grid, signal, measured = track.trace_on_grid(t0, trace, weight)
    movement = track.movement_on_grid(t0, c["face"], c["move"], c["aspect"], grid)
    times, E, w, sway = track.evidence_map(grid, signal, measured, movement, c["p"])
    belief = track.forward(E, w, c["p"])
    k = len(times)
    out.update(signal=signal, gridMeasured=measured, movement=movement[::10].ravel() if movement.shape[1] else None,
               times=times, windowWeight=w, eLast=E[-1], eMiddle=E[k >> 1], swayLast=sway[-1], swayMiddle=sway[k >> 1],
               beliefLast=belief[-1])
    return out


def for_node(c):
    """A case as plain lists for the JSON file (the JavaScript's names for the settings)."""
    out = {key: (value.ravel().tolist() if isinstance(value, np.ndarray) else value) for key, value in c.items()}
    if c.get("kind") == "follow":
        out["n"], out["r"] = c["count"].shape
    if c.get("p"):
        out["p"] = {JS_NAMES[key]: value for key, value in c["p"].items()}
    return out


def node_side(cases, folder, *more):
    """Run tests/js_engine_track.mjs on the cases; its results by case name."""
    path = Path(folder) / "engine_track_cases.json"
    # JSON has no NaN: Python writes the word NaN, which JavaScript refuses; null is what it reads.
    path.write_text(json.dumps([for_node(c) for c in cases]).replace("NaN", "null"), encoding="utf-8")
    out = subprocess.run(["node", str(REPO / "tests" / "js_engine_track.mjs"), str(path), *more], capture_output=True,
                         text=True, check=True, cwd=REPO, encoding="utf-8")
    return {entry["name"]: entry for entry in json.loads(out.stdout)}


def apart(js, py):
    """Largest difference between two lists of numbers, as a share of the Python's largest."""
    js, py = np.asarray(js, float), np.asarray(py, float)
    assert js.shape == py.shape and np.isfinite(js).all()
    if not py.size:
        return 0.0
    return float(np.abs(js - py).max() / (np.abs(py).max() or 1.0))


def differences(py, js):
    """{entry: largest difference} for one "follow" case; follow's numbers in their own units."""
    out = {}
    for key in ("trace", "weight", "signal", "gridMeasured", "times", "windowWeight", "eLast", "eMiddle", "swayLast",
                "swayMiddle", "beliefLast"):
        out[key] = apart(js[key], py[key])
    assert (js["movement"] is None) == (py["movement"] is None)
    if py["movement"] is not None:
        # Movement is measured in face widths: a difference is given against 1 width, since a
        # face that holds still leaves nothing but rounding to compare.
        out["movement"] = float(np.abs(np.asarray(js["movement"], float) - py["movement"]).max())
    assert (js["follow"] is None) == (py["follow"] is None)
    if py["follow"] is not None:
        assert set(js["follow"]) == set(py["follow"])
        for key, value in py["follow"].items():
            out[key] = abs(js["follow"][key] - value)
    return out


@pytest.fixture(scope="module")
def both(tmp_path_factory):
    """Every made-up case run on both sides: {name: (python's, node's)}."""
    cases = follow_cases()
    js = node_side(cases, tmp_path_factory.mktemp("engine_track"))
    return {c["name"]: (python_side(c), js[c["name"]]) for c in cases}


# --- the tests --------------------------------------------------------------------------------------------

@pytest.mark.parametrize("name", [
    "clear pulse, 60 s", "weak pulse", "uneven frame times", "regions dropping out", "a gap of a second without frames",
    "a face swaying at the rate", "frames without a face", "short clip, 5 s", "12 regions", "other settings",
])
def test_the_javascript_gives_the_pythons_numbers(both, name):
    py, js = both[name]
    assert py["follow"] is not None  # the case is one where a rate is given
    found = differences(py, js)
    assert set(found) >= {"trace", "weight", "signal", "bpm", "confidence", "settled", "measured", "sway"}
    too_far = {key: value for key, value in found.items() if value > LIMITS.get(key, 1e-6)}
    assert not too_far, f"{name}: {too_far}"


@pytest.mark.parametrize("name", ["too short, 2 s", "lost for the last 12 s", "nothing measured"])
def test_nothing_is_said_on_either_side(both, name):
    py, js = both[name]
    assert py["follow"] is None and js["follow"] is None
    assert apart(js["trace"], py["trace"]) <= LIMITS["trace"] and apart(js["weight"], py["weight"]) <= LIMITS["weight"]


def test_the_made_up_cases_are_what_they_say(both):
    """The cases must reach the code they are there for (else agreement shows nothing)."""
    clear = both["clear pulse, 60 s"][0]
    assert clear["follow"]["bpm"] == pytest.approx(72, abs=2) and clear["follow"]["confidence"] > 0.8
    assert both["weak pulse"][0]["follow"]["confidence"] < clear["follow"]["confidence"]
    assert both["a face swaying at the rate"][0]["follow"]["sway"] < 0.3
    gaps = both["a gap of a second without frames"][0]["gridMeasured"]
    assert 0.8 < gaps.mean() < 0.9 and np.abs(np.diff(gaps)).sum() == 4  # two holes: the short stretch between the last two gaps is left out
    assert both["regions dropping out"][0]["weight"].min() == 0 and both["frames without a face"][0]["gridMeasured"].min() == 0
    assert both["nothing measured"][0]["weight"].max() == 0
    assert 0.2 < both["short clip, 5 s"][0]["follow"]["measured"] < 0.6  # half a window


def test_the_stages_that_need_no_filter(tmp_path):
    """The map from a given signal, the drift table, the belief and the answer, each on its own
    (so a difference can be told apart from one in the band-pass filter), and the face's
    position from its landmarks."""
    rng = np.random.default_rng(20)
    m = 26 * 30 + 7
    grid = np.arange(m) / track.FS
    signal = np.sin(2 * np.pi * 1.3 * grid) + 0.4 * np.sin(2 * np.pi * 2.6 * grid + 1) + rng.normal(0, 1.5, m)
    measured = np.ones(m)
    signal[300:420], measured[300:420] = 0, 0  # a gap
    movement = 0.01 * rng.normal(0, 1, (m, 4)) + 0.02 * np.sin(2 * np.pi * 1.3 * grid)[:, None] * [1, 0.5, 0, 0.2]
    other = {"window_s": 7.0, "step_s": 0.3, "harmonic": 0.8, "beta": 2.0, "walk_bpm": 0.7, "jump": 0.2, "sway_ref": 1.0}
    landmarks = canonical_landmarks().astype(np.float64)
    cases = [{"kind": "landmarks", "name": "landmarks", "landmarks": landmarks},
             {"kind": "transition", "name": "transition", "p": None},
             {"kind": "transition", "name": "transition, other settings", "p": other}]
    maps = {}
    for name, p, moving in (("usual", None, movement), ("other settings", other, movement), ("no movement", None, None)):
        maps[name] = track.evidence_map(grid, signal, measured, np.zeros((m, 0)) if moving is None else moving, p)
        cases.append({"kind": "evidence", "name": f"evidence, {name}", "signal": signal, "measured": measured,
                      "movement": moving, "p": p})
        cases.append({"kind": "forward", "name": f"forward, {name}", "E": maps[name][1], "weight": maps[name][2], "p": p})
    js = node_side(cases, tmp_path)

    assert apart(js["landmarks"]["move"], track.face_movement(landmarks)) < 1e-12
    for name, p in (("transition", None), ("transition, other settings", other)):
        T = track.transition_matrix(p)
        got = js[name]
        assert got["rates"] == track.BPMS.tolist()
        assert max(apart(got["first"], T[0]), apart(got["middle"], T[len(T) >> 1]), apart(got["last"], T[-1])) < 1e-12
    for name, p in (("usual", None), ("other settings", other), ("no movement", None)):
        times, E, weight, sway = maps[name]
        got = js[f"evidence, {name}"]
        assert apart(got["times"], times) < 1e-12 and apart(got["weight"], weight) < 1e-12
        assert apart(got["E"], E.ravel()) < 1e-9 and apart(got["sway"], sway.ravel()) < 1e-9
        got = js[f"forward, {name}"]
        belief = track.forward(E, weight, p)
        assert apart(got["belief"], belief.ravel()) < 1e-9
        rate, share = track.answer(belief[-1], 60.0 / {**track.P, **(p or {})}["window_s"])
        assert got["answer"][0] == pytest.approx(rate, abs=1e-9) and got["answer"][1] == pytest.approx(share, abs=1e-9)
    assert (maps["no movement"][3] == 1).all() and maps["usual"][3].min() < 0.9  # the sway stage had work to do


def test_the_settings_are_the_same_on_both_sides():
    out = subprocess.run(["node", "--input-type=module", "-e",
                          "import { FS, P } from './web/engine/track.js';"
                          "import * as c from './web/engine/clean.js';"
                          "console.log(JSON.stringify({ FS, P, clean: [c.TREND, c.TREND_GRID, c.RIDGE, c.SCATTER_FLOOR] }))"],
                         capture_output=True, text=True, check=True, cwd=REPO, encoding="utf-8")
    js = json.loads(out.stdout)
    assert js["FS"] == track.FS and js["P"] == {JS_NAMES[key]: value for key, value in track.P.items()}
    assert js["clean"] == [clean.TREND, clean.TREND_GRID, clean.RIDGE, clean.SCATTER_FLOOR]
