"""Phase 3 step 4: a heart rate is shown as a clear pulse only if it is believable.

The check itself (pulsescape/confidence/believe.py) on made-up faces whose
truth is known, its live buffer (pulsescape/livebelief.py), the hub passing
the verdict on to the viewer and the phone, the words both pages show, and
the console check (`pulsescape analyze`).
"""

import asyncio
import json
import shutil
import subprocess
from pathlib import Path

import numpy as np
import pytest

from pulsescape.confidence import believe
from pulsescape.hub import Hub, estimate_for_phone
from pulsescape.livebelief import NOT_CHECKED, LiveBelief, add_belief, clarity
from pulsescape.regions import load_regions
from pulsescape.simulate import canonical_landmarks, fake_frame
from pulsescape.synthetic import region_colours, skin_colour
from tests.simphone import IDS, SIM_HELLO, simulator_frames, synthetic_frames

REPO = Path(__file__).resolve().parent.parent
needs_node = pytest.mark.skipif(shutil.which("node") is None, reason="node not installed")
REGIONS = load_regions()
R = len(REGIONS)
SIDE = [r.side for r in REGIONS]
HEIGHT_ON_FACE = np.array([r.centre[1] for r in REGIONS])
EYES = canonical_landmarks()[list(believe.EYE_POINTS), :2]
HELLO = {**SIM_HELLO, "regions": [r.id for r in REGIONS]}


def judge(asked_bpm, seed=0, seconds=12.0, eyes=None, holes=0.0, **colours):
    """The verdict on `asked_bpm` for a made-up face (synthetic.region_colours with **colours)."""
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
    eye_points = np.repeat(EYES[None], n, axis=0) if eyes is None else eyes(t_ms)
    with np.errstate(invalid="ignore", divide="ignore"):
        scores = believe.evidence(t_ms / 1000, rgb, count, np.ones(n, bool), eye_points, asked_bpm,
                                  side=SIDE, centre_y=HEIGHT_ON_FACE, aspect=16 / 9)
    return believe.verdict(scores, asked_bpm)


def shaking(amount, bpm):
    """Eye corners moving left and right by `amount` of the picture's width, `bpm` times a minute."""
    def eyes(t_ms):
        e = np.repeat(EYES[None], len(t_ms), axis=0).copy()
        e[:, :, 0] += amount * np.sin(2 * np.pi * bpm / 60 * t_ms / 1000)[:, None]
        return e
    return eyes


# --- the check itself ------------------------------------------------------------------------

@pytest.mark.parametrize("seed", range(3))
def test_a_real_pulse_is_believed_at_its_own_rate_only(seed):
    right = judge(72, seed, bpm=72)
    assert right["believed"] and right["confidence"] > 0.85 and right["reason"] is None
    assert min(right["checks"][k] for k in ("colour", "halves", "regions", "motion", "stability")) > 0.7
    faint = judge(72, seed, bpm=72, strength=np.full(R, 0.25))  # a 0.1% pulse, as on a real face
    assert faint["believed"] and faint["confidence"] > 0.85
    wrong = judge(95, seed, bpm=72)  # the pulse is at 72: 95 is not supported by anything
    assert not wrong["believed"] and wrong["confidence"] < 0.2 and wrong["reason"] in believe.REASONS.values()


@pytest.mark.parametrize("seed", range(3))
def test_a_flicker_of_the_light_is_not_a_pulse(seed):
    # No pulse at all; the brightness goes up and down 72 times a minute, all three colours alike.
    v = judge(72, seed, strength=np.zeros(R), bob_bpm=72, bob=0.01)
    assert not v["believed"] and v["confidence"] < 0.2
    assert v["checks"]["colour"] < 0.5
    assert judge(72, seed, strength=np.zeros(R))["believed"] is False  # nor is plain noise


def test_a_rhythm_on_one_patch_of_the_face_is_not_enough():
    whole = judge(72, bpm=72)
    forehead = judge(72, bpm=72, strength=(HEIGHT_ON_FACE > 3.5).astype(float))
    assert not forehead["believed"] and forehead["weakest"] == "regions"
    assert "too few areas" in forehead["reason"]
    one_side = judge(72, bpm=72, strength=np.array([1.0 if s == "left" else 0.0 for s in SIDE]))
    assert one_side["checks"]["halves"] < whole["checks"]["halves"] - 0.15  # noticed, though not a veto alone


def test_the_faces_own_movement_at_that_rate_counts_against_it():
    still = judge(72, bpm=72)
    same_rate = judge(72, bpm=72, eyes=shaking(0.02, 72))  # the picture shakes exactly at the "pulse"
    assert same_rate["checks"]["motion"] < 0.3 < still["checks"]["motion"]
    assert not same_rate["believed"] and same_rate["weakest"] == "motion" and "moves" in same_rate["reason"]
    other_rate = judge(72, bpm=72, eyes=shaking(0.02, 110))  # shaking, but at another rhythm
    assert other_rate["checks"]["motion"] > same_rate["checks"]["motion"] + 0.2 and other_rate["believed"]


def test_gaps_are_tolerated_and_too_little_is_said():
    assert judge(72, bpm=72, holes=0.3)["believed"]  # 30% of the region measurements missing
    little = judge(72, bpm=72, seconds=1.5)
    assert little == {"confidence": 0.0, "believed": False, "weakest": None, "reason": believe.TOO_LITTLE, "checks": None}
    fast = judge(200, bpm=72)
    assert not fast["believed"] and fast["reason"] == believe.OUT_OF_RANGE
    json.dumps(judge(72, bpm=72), allow_nan=False)  # the verdict can be sent to a page as it is


# --- the live buffer -----------------------------------------------------------------------------

def test_the_live_buffer_keeps_the_last_seconds_and_refuses_bad_times():
    frames, _ = simulator_frames(16, bpm=72)
    belief = LiveBelief(REGIONS)
    assert all(belief.add(f) for f in frames)
    assert not belief.add(frames[-1]) and not belief.add(frames[-5])  # repeated, out of order
    snap = belief.snapshot()
    assert 15.5 < (snap.t_ms[-1] - snap.t_ms[0]) / 1000 <= 60.0 and snap.with_regions == len(snap.t_ms)  # up to a minute is kept
    v = belief.judge(snap, 72.0)
    assert v["believed"] and v["confidence"] > 0.8
    assert not belief.judge(snap, 100.0)["believed"]
    restarted = fake_frame(0, 5.0, 10.0, np.full((3, 3), 100.0), canonical_landmarks())  # the phone's clock began again
    assert belief.add(restarted) and len(belief.snapshot().t_ms) == 1


def test_a_source_without_regions_is_not_judged():
    belief = LiveBelief(REGIONS)
    for f in synthetic_frames(13):  # patches only, like a phone page opened with ?regions=0
        belief.add(f)
    assert belief.judge(belief.snapshot(), 72.0) is None
    frames, _ = simulator_frames(13)
    other = LiveBelief(REGIONS)
    other.regions_ok = False  # this phone measures other regions than the server's
    for f in frames:
        other.add(f)
    assert other.judge(other.snapshot(), 72.0) is None
    result = add_belief({"status": "ok", "valid": True, "series": {"face": {"bpm": 72.0, "snr_db": 9.0}}},
                        other, other.snapshot())
    assert result["belief"] is None and result["belief_note"] == NOT_CHECKED
    no_rate = add_belief({"status": "ok", "valid": False, "problem": "face_lost", "series": {"face": {"bpm": None}}},
                         other, other.snapshot())
    assert no_rate["belief"] is None and "belief_note" not in no_rate  # nothing to judge, nothing to explain


def test_the_word_shown_with_a_rate():
    yes = {"believed": True, "confidence": 0.9, "reason": None}
    no = {"believed": False, "confidence": 0.1, "reason": believe.REASONS["colour"]}
    assert clarity(8.0, yes) == ("clear", None) and clarity(1.5, yes) == ("weak", None)
    assert clarity(8.0, no) == ("unclear", believe.REASONS["colour"])  # stands out, but is not a pulse
    assert clarity(-2.0, yes) == ("unclear", "more noise than pulse")
    assert clarity(8.0, None) == ("clear", None)  # can't be checked: the noise figure alone, as before
    assert clarity(None, yes) == (None, None)


# --- through the hub, to the viewer and the phone ---------------------------------------------------

def run_session(frames):
    async def scenario():
        hub = Hub()
        to_phone = []

        async def send(message):
            to_phone.append(message)

        hub.phone_session("s1", "rec", HELLO, IDS, tracker=None)
        hub.phone_listener("s1", send)
        for f in frames:
            hub.phone_frame("s1", f)
        return await hub.update(), to_phone

    return asyncio.run(scenario())


def test_a_simulated_pulse_is_believed_and_shown_clear():
    frames, _ = simulator_frames(20, bpm=72)
    result, to_phone = run_session(frames)
    assert result["series"]["face"]["bpm"] == pytest.approx(72, abs=2)
    assert result["belief"]["believed"] and result["belief"]["confidence"] > 0.8 and "belief_note" not in result
    assert to_phone[-1]["clarity"] == "clear" and to_phone[-1]["why"] is None
    json.dumps(result, allow_nan=False)


def test_a_rhythm_that_stands_out_but_is_not_a_pulse_is_held_back():
    # Made up to separate the two questions: the three patches carry a clean blood-coloured rhythm
    # (so the heart-rate maths reports 80 with a high SNR), while the skin regions of the same face
    # show only the light going up and down at that rate.
    rng = np.random.default_rng(3)
    n = 20 * 30
    t = np.arange(n) * 1000 / 30
    patches = np.stack([skin_colour(t, rng, bpm=80) for _ in IDS], axis=1)
    regions = region_colours(t, rng, strength=np.zeros(R), pixels=np.full(R, 1000.0), bob_bpm=80, bob=0.01)
    lm = canonical_landmarks()
    frames = [fake_frame(i, t[i], t[i] + 5, patches[i], lm, region_rgb=regions[i]) for i in range(n)]
    result, to_phone = run_session(frames)
    face = result["series"]["face"]
    assert face["bpm"] == pytest.approx(80, abs=2) and face["snr_db"] > 3  # "clear", by the noise figure alone
    assert result["belief"]["believed"] is False and result["belief"]["reason"] in believe.REASONS.values()
    # Shown all the same (the rule: try its best), but never as "clear" or "likely": the
    # rate on screen is the tracker's best guess from the regions.
    said = to_phone[-1]
    assert result["shown"]["source"] == "tracker" and said["clarity"] == "best guess" and said["bpm"] is not None


def test_without_regions_the_estimate_is_as_before_and_says_it_was_not_checked():
    result, to_phone = run_session(synthetic_frames(20))
    assert result["belief"] is None and result["belief_note"] == NOT_CHECKED
    assert to_phone[-1]["clarity"] == "clear"
    e = estimate_for_phone({"type": "results", "status": "ok", "valid": True, "problem": None,
                            "series": {"face": {"bpm": 70.0, "snr_db": 5.0}},
                            "belief": {"believed": False, "confidence": 0.2, "reason": "x"}})
    assert (e["clarity"], e["why"]) == ("unclear", "x")


# --- the words on the pages --------------------------------------------------------------------------

@needs_node
def test_the_viewer_and_the_phone_say_why_a_rate_is_held_back():
    out = subprocess.run(["node", str(REPO / "tests" / "js_quality.mjs")], capture_output=True, text=True,
                         check=True, cwd=REPO, encoding="utf-8")
    js = json.loads(out.stdout)
    assert js["believed"] == ["clear signal · SNR 8.2 dB", "ok"]
    assert js["notChecked"] == js["believed"]
    text, css = js["notBelieved"]
    assert css == "bad" and text.startswith("unclear") and "not believable as a pulse" in text
    assert "its colours are not blood's" in text and "SNR 8.2 dB" in text
    assert js["noisy"] == ["unclear: more noise than pulse · SNR -2.0 dB", "bad"]  # noise comes first, either way
    assert js["weak"][1] == "warn" and js["lost"][1] == "dim"
    phone = js["phone"]
    assert "no clear pulse yet (it matches how the face moves in the picture)" in phone
    assert "88" not in phone  # no number for a rate that is not believed


# --- the console check ---------------------------------------------------------------------------------

def test_the_timeline_replays_what_the_live_display_would_have_said(tmp_path):
    from pulsescape.livecheck import format_timeline, timeline
    from pulsescape.recording.reader import Recording
    from pulsescape.recording.writer import RecordingWriter
    from pulsescape.protocol import encode_frame

    frames, _ = simulator_frames(31, bpm=72)
    regions_json = json.loads((REPO / "shared" / "regions.json").read_text(encoding="utf-8"))
    patches_json = json.loads((REPO / "shared" / "patches.json").read_text(encoding="utf-8"))
    writer = RecordingWriter(tmp_path / "rec", {"hello": HELLO, "patches": patches_json, "regions": regions_json})
    for i, f in enumerate(frames):
        writer.write_frame(encode_frame(f), 1_700_000_000 * 10**9 + i * 33_000_000)
    writer.close()
    rows = timeline(Recording(tmp_path / "rec"), REGIONS, every_s=5.0)
    # Before 12 s of face the 10 s reading is still collecting: at most the tracker's rate is shown.
    assert all(r["shown"] in ("collecting", "likely", "best guess") for r in rows[:2])
    assert rows[1]["bpm"] == pytest.approx(72, abs=3) and rows[1]["shown"] != "collecting"
    later = [r for r in rows if r["t_s"] >= 15]
    assert len(later) >= 3 and all(r["shown"] == "clear" and r["belief"]["believed"] for r in later)
    assert all(r["bpm"] == pytest.approx(72, abs=2) for r in later)
    text = "\n".join(format_timeline(rows))
    assert "What the live display would have shown" in text and "clear" in text and "followed over time" in text
