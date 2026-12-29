"""Phase 3 step 5: a best-guess heart rate that keeps going when the 10 s reading gives up.

The cleaned region trace (pulsescape/signal/clean.py) and the rate tracker
(pulsescape/signal/track.py) on made-up faces whose truth is known; the rule
for what is shown (pulsescape/livebelief.py: clear / likely / best guess);
and the words on the phone and in the viewer.
"""

import asyncio
import dataclasses
import json
import shutil
import subprocess
from pathlib import Path

import numpy as np
import pytest

from pulsescape.hub import Hub
from pulsescape.livebelief import FACE_LOST_S, LiveBelief, shown
from pulsescape.regions import load_regions
from pulsescape.signal import clean, track
from pulsescape.simulate import canonical_landmarks
from pulsescape.synthetic import region_colours
from tests.simphone import IDS, SIM_HELLO, simulator_frames

REPO = Path(__file__).resolve().parent.parent
needs_node = pytest.mark.skipif(shutil.which("node") is None, reason="node not installed")
REGIONS = load_regions()
R = len(REGIONS)
HELLO = {**SIM_HELLO, "regions": [r.id for r in REGIONS]}
MOVE = track.face_movement(canonical_landmarks())


def made_up(seconds=30.0, seed=0, holes=0.0, steps_every_s=None, **colours):
    """Region colours of a made-up face: times (s), rgb (N, R, 3), count (N, R)."""
    rng = np.random.default_rng(seed)
    n = int(seconds * 30)
    t_ms = np.arange(n) * 1000 / 30 + rng.normal(0, 1.0, n)
    colours.setdefault("strength", np.full(R, 0.5))  # a 0.2% pulse
    colours.setdefault("pixels", np.full(R, 1000.0))
    rgb = region_colours(t_ms, rng, **colours)
    if steps_every_s:  # the whole picture gets 5% brighter or darker in one frame, again and again
        rgb *= np.where((t_ms / 1000 // steps_every_s) % 2 == 0, 1.0, 1.05)[:, None, None]
    count = np.full((n, R), 1000.0)
    if holes:
        gone = rng.random((n, R)) < holes
        rgb[gone], count[gone] = np.nan, 0
    return t_ms / 1000, rgb, count


def followed(t, rgb, count, move=None):
    n = len(t)
    trace, weight = clean.clean_trace(t, rgb, count)
    face = np.ones(n, bool)
    usable = (count > 0).mean(axis=1) >= track.P["min_fraction"]
    move = np.repeat(MOVE[None], n, axis=0) if move is None else move
    return track.follow(t, trace, weight, face, usable, move, 16 / 9)


# --- the cleaned trace and the tracker ---------------------------------------------------------------

@pytest.mark.parametrize("bpm", [55, 72, 104, 150])
def test_the_tracker_finds_a_steady_pulse(bpm):
    got = followed(*made_up(bpm=bpm))
    assert got["bpm"] == pytest.approx(bpm, abs=2) and got["confidence"] > 0.8
    assert got["measured"] > 0.95 and got["sway"] > 0.95 and got["settled"] > 0.8


def test_it_keeps_going_through_missing_regions_and_jumps_of_the_light():
    # A third of the region measurements missing, and the light stepping by 5% every 3 s: the
    # kind of input on which the 10 s reading gives no estimate at all.
    got = followed(*made_up(bpm=66, holes=0.33, steps_every_s=3.0))
    assert got["bpm"] == pytest.approx(66, abs=3)


def test_a_flicker_of_the_light_does_not_carry_the_tracker_off():
    # The pulse is at 72; the brightness bobs at 95, five times stronger. Brightness moves all
    # three colours alike and is taken out before the tracker sees it.
    got = followed(*made_up(bpm=72, bob_bpm=95, bob=0.01))
    assert got["bpm"] == pytest.approx(72, abs=2)


def test_it_follows_a_rate_that_changes_slowly():
    # 60 a minute rising to 75 over 40 s, written as a phase so the wave has no kinks.
    rng = np.random.default_rng(1)
    n = 40 * 30
    t = np.arange(n) / 30
    rate_hz = (60 + 15 * t / 40) / 60
    phase = 2 * np.pi * np.cumsum(rate_hz) / 30
    wave = np.sin(phase) + 0.35 * np.sin(2 * phase + 0.6)
    blood = np.array([0.33, 0.77, 0.53]) / np.mean([0.33, 0.77, 0.53])
    light = 1 + 0.08 * np.sin(2 * np.pi * 0.03 * t)  # the slow drift of a real camera's exposure
    rgb = (np.array([180.0, 120.0, 100.0]) * (1 + 0.002 * wave[:, None, None] * blood) * light[:, None, None]
           + rng.normal(0, 0.3, (n, R, 3)))
    count = np.full((n, R), 1000.0)
    middle = followed(t[: 20 * 30], rgb[: 20 * 30], count[: 20 * 30])
    end = followed(t, rgb, count)
    # The true rate is 67.5 at 20 s and 75 at 40 s. The tracker reads the newest rate, a little
    # high on a rising rate (measured here: 69.5 and about 75).
    assert middle["bpm"] == pytest.approx(67.5, abs=4) and end["bpm"] == pytest.approx(75, abs=4)
    assert end["bpm"] - middle["bpm"] > 4


def test_swaying_at_the_rate_lowers_the_confidence_not_the_answer():
    t, rgb, count = made_up(bpm=72)
    move = np.repeat(MOVE[None], len(t), axis=0).copy()
    move[:, 0] += 0.06 * MOVE[2] * np.sin(2 * np.pi * 72 / 60 * t)  # the face goes left-right by 6% of its width
    still, swaying = followed(t, rgb, count), followed(t, rgb, count, move)
    assert swaying["bpm"] == pytest.approx(72, abs=2)
    assert swaying["sway"] < 0.3 and swaying["confidence"] < 0.3 < still["confidence"]


def test_known_limit_in_perfectly_constant_light_the_cleaning_eats_part_of_the_pulse():
    # The cleaning uses each region's red as a stand-in for brightness. Blood changes red a
    # little too, so when NOTHING else changes the red (no drift of the light at all, which no
    # real recording has shown), part of the pulse is subtracted with it. The display covers
    # this case: such a clean picture gives a "clear" 10 s reading, which is shown first.
    with_drift = followed(*made_up(bpm=60, drift=0.08))
    without = followed(*made_up(bpm=60, drift=0.0))
    assert with_drift["confidence"] > 0.9 and with_drift["bpm"] == pytest.approx(60, abs=1)
    assert without["confidence"] < with_drift["confidence"] - 0.3  # if this ever fails, the limit is gone: good


def test_nothing_is_said_without_enough_face():
    t, rgb, count = made_up(seconds=2.0)
    assert followed(t, rgb, count) is None  # under 3 s of face
    t, rgb, count = made_up(seconds=30.0)
    rgb[-12 * 30:], count[-12 * 30:] = np.nan, 0  # nothing measured for the last 12 s
    trace, weight = clean.clean_trace(t, rgb, count)
    usable = (count > 0).mean(axis=1) >= 0.5
    assert track.follow(t, trace, weight, np.ones(len(t), bool), usable, np.repeat(MOVE[None], len(t), axis=0), 16 / 9) is None
    assert clean.clean_trace(t, np.full_like(rgb, np.nan), np.zeros_like(count))[1].max() == 0  # nothing at all


# --- what is shown ----------------------------------------------------------------------------------------

def window(bpm=70.0, snr=8.0, believed=True, **more):
    return {"status": "ok", "valid": True, "problem": None, "series": {"face": {"bpm": bpm, "snr_db": snr}},
            "belief": {"believed": believed, "confidence": 0.9 if believed else 0.1, "reason": None if believed else "why not"},
            **more}


def guess(bpm=66.0, confidence=0.8, believed=True, sway=1.0):
    return {"bpm": bpm, "confidence": confidence, "settled": 0.9, "measured": 1.0, "sway": sway,
            "belief": {"believed": believed, "confidence": 0.9 if believed else 0.1, "reason": None if believed else "why not"}}


def test_the_rule_for_the_one_rate_on_screen():
    held = {"status": "ok", "valid": False, "problem": "jump", "series": {"face": {"bpm": None, "snr_db": None}}}
    # The number is the tracker's rate whenever there is one (the most accurate number on
    # real recordings); a clear 10 s reading earns the word "clear" only when it agrees.
    assert shown(window(guess=guess(bpm=68.5))) == {"bpm": 68.5, "word": "clear", "why": None, "source": "tracker"}
    assert shown(window(guess=guess())) == {"bpm": 66.0, "word": "likely", "why": None, "source": "tracker"}  # 4 apart
    assert shown(window(guess=guess(confidence=0.3)))["word"] == "best guess"  # apart, and the tracker unsure
    assert shown(window(snr=1.0, guess=guess(bpm=70.0)))["word"] == "likely"  # a weak reading can't make it "clear"
    # The 10 s reading gives up (a jump): the tracker's rate is shown, with a word for how sure.
    assert shown({**held, "guess": guess()}) == {"bpm": 66.0, "word": "likely", "why": None, "source": "tracker"}
    assert shown({**held, "guess": guess(confidence=0.3)})["word"] == "best guess"
    assert shown({**held, "guess": guess(confidence=0.69)})["word"] == "best guess"  # "likely" from 0.7
    # "likely" goes by the tracker's sureness alone: the check's doubt does not take it away
    # (it doubted whole recordings whose number was right), it is the reason given with a best guess.
    assert shown({**held, "guess": guess(believed=False)}) == {"bpm": 66.0, "word": "likely", "why": None, "source": "tracker"}
    doubted = shown({**held, "guess": guess(confidence=0.5, believed=False)})
    assert (doubted["bpm"], doubted["word"], doubted["why"]) == (66.0, "best guess", "why not")
    # Without an objection from the check, the doubt is the lowest part of the tracker's sureness.
    assert "moves" in shown({**held, "guess": guess(confidence=0.2, sway=0.2)})["why"]
    assert shown({**held, "guess": guess(confidence=0.3)})["why"] == "the rate followed over time has not settled yet"
    # A 10 s reading that is not believed is not shown as clear: the tracker's rate goes on screen.
    assert shown(window(believed=False, guess=guess()))["source"] == "tracker"
    # While the 10 s reading is still collecting, a best guess can already be there.
    assert shown({"status": "warming_up", "guess": guess(confidence=0.2)})["word"] == "best guess"
    # No rate at all: only then nothing is shown, with the reason.
    assert shown({**held, "guess": None}) == {"bpm": None, "word": None, "why": "jump", "source": None}
    # A source without regions has no tracker: the 10 s reading with its old words.
    assert shown(window(snr=1.0, guess=None))["word"] == "weak"
    assert shown(window(believed=False, guess=None))["word"] == "unclear"


def run_session(frames, hello=HELLO):
    async def scenario():
        hub = Hub()
        to_phone = []

        async def send(message):
            to_phone.append(message)

        hub.phone_session("s1", "rec", hello, IDS, tracker=None)
        hub.phone_listener("s1", send)
        for f in frames:
            hub.phone_frame("s1", f)
        return await hub.update(), to_phone

    return asyncio.run(scenario())


def jumpy(frames, every=75):
    """The same frames with the light stepping by 6% every 2.5 s, in patches and regions alike."""
    return [dataclasses.replace(f, patch_rgb=f.patch_rgb * (1.06 if (i // every) % 2 else 1.0),
                                region_rgb=f.region_rgb * (1.06 if (i // every) % 2 else 1.0))
            for i, f in enumerate(frames)]


def test_when_the_reading_gives_up_the_phone_still_gets_a_rate():
    frames, _ = simulator_frames(30, bpm=66)
    result, to_phone = run_session(jumpy(frames))
    assert result["valid"] is False and result["problem"] == "jump"  # the 10 s reading: no estimate
    assert result["guess"]["bpm"] == pytest.approx(66, abs=3)
    assert result["shown"]["source"] == "tracker" and result["shown"]["word"] in ("likely", "best guess")
    said = to_phone[-1]
    assert said["bpm"] == pytest.approx(66, abs=3) and said["clarity"] == result["shown"]["word"]
    json.dumps(result, allow_nan=False)


def test_a_best_guess_comes_before_the_reading_has_collected_enough():
    frames, _ = simulator_frames(8, bpm=72)
    result, to_phone = run_session(frames)
    assert result["status"] == "warming_up"
    assert to_phone[-1]["bpm"] == pytest.approx(72, abs=3) and to_phone[-1]["clarity"] in ("likely", "best guess")
    assert to_phone[-1]["seconds"] < 12  # and it still says how far the reading has got


def test_an_old_rate_is_never_shown_once_the_face_has_gone():
    frames, _ = simulator_frames(30, bpm=72)
    belief = LiveBelief(REGIONS)
    for f in frames:
        belief.add(f)
    assert belief.guess(belief.snapshot())["bpm"] == pytest.approx(72, abs=2)
    last = frames[-1]
    for k in range(1, int((FACE_LOST_S + 0.5) * 30)):  # the face leaves the picture
        belief.add(dataclasses.replace(last, frame_index=last.frame_index + k, face_found=False, landmarks=None,
                                       t_capture_ms=last.t_capture_ms + k * 1000 / 30))
    assert belief.guess(belief.snapshot()) is None


# --- a switch to the other camera -------------------------------------------------------------------------

def later(frames, seconds):
    """The same frames, `seconds` later on the phone's clock."""
    ms = seconds * 1000.0
    return [dataclasses.replace(f, frame_index=f.frame_index + int(seconds * 30), t_capture_ms=f.t_capture_ms + ms,
                                t_callback_ms=f.t_callback_ms + ms, t_send_ms=f.t_send_ms + ms) for f in frames]


def two_faces(switch):
    """25 s of one face at 100 a minute, then 9 s of another at 66. switch: the camera_switch
    message the phone sends in between (None = it sends none). Returns the hub and its result."""
    async def scenario():
        hub = Hub()

        async def send(message):
            pass

        hub.phone_session("s1", "rec", {**HELLO, "camera": {**HELLO["camera"], "facingMode": "user"}}, IDS, tracker=None)
        hub.phone_listener("s1", send)
        for f in simulator_frames(25, bpm=100)[0]:
            hub.phone_frame("s1", f)
        if switch is not None:
            hub.phone_camera_switch("s1", switch)
        for f in later(simulator_frames(9, bpm=66, seed=1)[0], 25):
            hub.phone_frame("s1", f)
        return hub, await hub.update()

    return asyncio.run(scenario())


def test_which_way_the_camera_faces():
    from pulsescape.livebelief import another_view, facing_of

    assert facing_of({"type": "hello", "camera": {"facingMode": "user"}}) == "user"
    assert facing_of({"type": "camera_switch", "settings": {"facingMode": "environment"}}) == "environment"
    assert facing_of({"type": "hello", "camera": {}}) is None and facing_of(None) is None
    assert another_view("user", "environment") and another_view("environment", "user")
    assert not another_view("user", "user")  # another picture size or lens on the same side
    assert another_view(None, "user") and another_view("user", None)  # can't be told: don't keep the old rate


def test_a_switch_between_front_and_rear_camera_starts_afresh():
    to_rear = {"type": "camera_switch", "settings": {"facingMode": "environment"}}
    hub, result = two_faces(to_rear)
    # Only the new face's 9 s are in the buffers, and the rate shown is the new face's.
    assert len(hub.beliefs["s1"].snapshot().t_ms) == 9 * 30 and len(hub.pipelines["s1"].snapshot().t_ms) == 9 * 30
    assert result["status"] == "warming_up"  # the 10 s reading collects again
    assert result["shown"]["bpm"] == pytest.approx(66, abs=3)
    # Without the message the tracker still believes the first face's rate, 9 s into the second.
    _, kept = two_faces(None)
    assert kept["shown"]["bpm"] == pytest.approx(100, abs=3)
    # A switch on the same side (another picture size) keeps everything.
    hub, _ = two_faces({"type": "camera_switch", "settings": {"facingMode": "user"}})
    assert len(hub.beliefs["s1"].snapshot().t_ms) == 34 * 30


def test_a_result_computed_from_the_old_picture_is_thrown_away():
    hub = Hub()
    hub.phone_session("s1", "rec", {**HELLO, "camera": {"facingMode": "user"}}, IDS, tracker=None)
    generation = hub.generation
    hub.phone_camera_switch("s1", {"type": "camera_switch", "settings": {"facingMode": "user"}})
    assert hub.generation == generation  # the same view: results in the making stay good
    hub.phone_camera_switch("s1", {"type": "camera_switch", "settings": {"facingMode": "environment"}})
    assert hub.generation == generation + 1  # hub.update() drops a result whose generation is old


def test_the_replay_check_starts_afresh_at_the_recorded_switch(tmp_path):
    from pulsescape.livecheck import timeline
    from pulsescape.protocol import encode_frame
    from pulsescape.recording.reader import Recording
    from pulsescape.recording.writer import RecordingWriter

    hello = {**HELLO, "camera": {**HELLO["camera"], "facingMode": "user"}}
    regions_json = json.loads((REPO / "shared" / "regions.json").read_text(encoding="utf-8"))
    patches_json = json.loads((REPO / "shared" / "patches.json").read_text(encoding="utf-8"))
    writer = RecordingWriter(tmp_path / "rec", {"hello": hello, "patches": patches_json, "regions": regions_json})
    base = 1_700_000_000 * 10**9
    frames = simulator_frames(25, bpm=100)[0] + later(simulator_frames(11, bpm=66, seed=1)[0], 25)
    for i, f in enumerate(frames):
        if i == 25 * 30:
            writer.write_event({"type": "camera_switch", "settings": {"facingMode": "environment"}}, base + i * 33_000_000 - 1)
        writer.write_frame(encode_frame(f), base + i * 33_000_000)
    writer.close()
    rows = {r["t_s"] // 5 * 5: r for r in timeline(Recording(tmp_path / "rec"), REGIONS, every_s=5.0)}
    assert rows[20]["bpm"] == pytest.approx(100, abs=3)
    assert rows[25]["bpm"] is None and rows[25]["shown"] == "collecting"  # just after the switch: nothing yet
    assert rows[35]["bpm"] == pytest.approx(66, abs=3)  # 10 s into the new picture: the new face's rate


# --- the words on the pages -------------------------------------------------------------------------------

@needs_node
def test_the_pages_show_the_best_guess_and_say_how_sure():
    out = subprocess.run(["node", str(REPO / "tests" / "js_headline.mjs")], capture_output=True, text=True,
                         check=True, cwd=REPO, encoding="utf-8")
    js = json.loads(out.stdout)
    v = js["viewer"]
    assert v["clear"] == {"bpm": 68.5, "cls": "ok", "text": "clear: followed over the last minute, and the 10 s "
                          "reading agrees · 10 s reading: 70 a minute, clear signal · SNR 8.0 dB"}
    assert v["apart"]["bpm"] == 64 and v["apart"]["text"].startswith("likely: ") and v["apart"]["cls"] == "warn"
    assert "10 s reading: 70 a minute, clear signal · SNR 8.0 dB" in v["apart"]["text"]  # its own number is named
    assert v["noRegions"] == {"bpm": 70, "text": "clear signal · SNR 8.0 dB", "cls": "ok"}
    assert v["likely"]["bpm"] == 66.2 and v["likely"]["text"].startswith("likely: followed over the last minute, and settled")
    assert "10 s reading: no estimate: sudden brightness or colour change" in v["likely"]["text"]
    assert v["guess"]["bpm"] == 61.5 and v["guess"]["cls"] == "warn"
    assert v["guess"]["text"].startswith("best guess, not confirmed: it matches how the face moves in the picture")
    assert v["early"]["bpm"] == 72 and "still collecting (6.1 of 12 s)" in v["early"]["text"]
    assert v["collecting"] == {"bpm": None, "text": "collecting", "cls": "dim"}
    assert v["none"]["bpm"] is None and v["none"]["cls"] == "dim"
    p = js["phone"]
    assert all(text.startswith("Estimated heart rate (experimental") for text in p.values())
    assert p["likely"].endswith("about 66 a minute · likely (followed over time)")
    assert p["guess"].endswith("about 62 a minute · best guess, not confirmed: it matches how the face moves in the picture")
    assert p["plainGuess"].endswith("about 62 a minute · best guess, not confirmed")
    assert p["early"].endswith("about 72 a minute · best guess, not confirmed")  # a rate before "collecting" is over
    assert p["old"].endswith("–")  # still never an old number as current
