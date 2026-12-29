"""`pulsescape analyze --deep`: the rate followed through a WHOLE recording, forward and backward.

track.follow_whole on made-up faces whose truth is known, and deepcheck.py on recordings
written to disk (one of them with a switch from the front to the rear camera).
"""

import json

import numpy as np
import pytest

from pulsescape import deepcheck
from pulsescape.protocol import encode_frame
from pulsescape.recording.reader import Recording
from pulsescape.recording.writer import RecordingWriter
from pulsescape.signal import clean, track
from tests.simphone import SIM_HELLO, simulator_frames
from tests.test_track import HELLO, MOVE, REGIONS, REPO, followed, later, made_up


def whole(t, rgb, count):
    n = len(t)
    trace, weight = clean.clean_trace(t, rgb, count)
    usable = (count > 0).mean(axis=1) >= track.P["min_fraction"]
    return track.follow_whole(t, trace, weight, np.ones(n, bool), usable, np.repeat(MOVE[None], n, axis=0), 16 / 9)


def test_every_moment_gets_the_rate_and_the_last_one_is_the_live_answer():
    t, rgb, count = made_up(seconds=40.0, bpm=66)
    got = whole(t, rgb, count)
    assert len(got["t_s"]) == len(got["bpm"]) == len(got["confidence"]) > 60  # a window every 0.5 s
    assert np.all(np.abs(got["bpm"] - 66) < 2)
    # At the end there is no "after": the whole-recording answer is the live one.
    live = followed(t, rgb, count)
    assert got["bpm"][-1] == pytest.approx(live["bpm"]) and got["confidence"][-1] == pytest.approx(live["confidence"])


def test_knowing_what_comes_after_makes_the_early_moments_surer():
    t, rgb, count = made_up(seconds=40.0, bpm=66)
    got = whole(t, rgb, count)
    k = int(np.argmin(np.abs(got["t_s"] - 6.0)))
    early = t <= got["t_s"][k]
    live = followed(t[early], rgb[early], count[early])  # what could be said 6 s in, live
    assert got["settled"][k] > live["settled"] + 0.3
    assert got["bpm"][k] == pytest.approx(66, abs=2)


def test_a_stretch_with_nothing_measured_is_bridged_from_both_sides_but_not_called_sure():
    t, rgb, count = made_up(seconds=60.0, bpm=72)
    hidden = (t > 22) & (t < 38)
    rgb[hidden], count[hidden] = np.nan, 0
    got = whole(t, rgb, count)
    inside = (got["t_s"] > 33) & (got["t_s"] < 37)  # windows that lie wholly in the hidden stretch
    assert inside.any() and np.all(got["measured"][inside] == 0) and np.all(got["confidence"][inside] == 0)
    assert np.all(np.abs(got["bpm"][inside] - 72) < 3)  # the rate is carried across all the same
    seen = got["measured"] > 0.9
    assert np.all(np.abs(got["bpm"][seen] - 72) < 2)


def test_nothing_is_said_without_enough_face():
    assert whole(*made_up(seconds=2.0)) is None
    t, rgb, count = made_up(seconds=20.0)
    assert whole(t, np.full_like(rgb, np.nan), np.zeros_like(count)) is None


# --- on recordings ---------------------------------------------------------------------------------------

def write(tmp_path, hello, frames, events=()):
    """events: (frame number, message) pairs, each written just before that frame."""
    meta = {"hello": hello, "patches": json.loads((REPO / "shared" / "patches.json").read_text(encoding="utf-8"))}
    if hello.get("regions"):
        meta["regions"] = json.loads((REPO / "shared" / "regions.json").read_text(encoding="utf-8"))
    writer = RecordingWriter(tmp_path / "rec", meta)
    base, events = 1_700_000_000 * 10**9, dict(events)
    for i, f in enumerate(frames):
        if i in events:
            writer.write_event(events[i], base + i * 33_000_000 - 1)
        writer.write_frame(encode_frame(f), base + i * 33_000_000)
    writer.close()
    return Recording(tmp_path / "rec")


def test_each_camera_view_is_followed_on_its_own_and_a_reference_belongs_to_its_view(tmp_path):
    hello = {**HELLO, "camera": {**HELLO["camera"], "facingMode": "user"}}
    frames = simulator_frames(20, bpm=100)[0] + later(simulator_frames(30, bpm=66, seed=1)[0], 20)
    rec = write(tmp_path, hello, frames, events=[
        (20 * 30, {"type": "camera_switch", "settings": {"facingMode": "environment"}}),
        (45 * 30, {"type": "reference", "t_ms": 45_000.0, "bpm": 66}),  # noted while the rear camera was on
    ])
    result = deepcheck.deep(rec, REGIONS)
    assert [v["facing"] for v in result] == ["user", "environment"]
    assert result[0]["start_s"] == 0 and result[1]["start_s"] == pytest.approx(20, abs=0.1)
    front, rear = result
    assert all(r["bpm"] == pytest.approx(100, abs=2) for r in front["rows"]) and len(front["rows"]) >= 3
    assert all(r["bpm"] == pytest.approx(66, abs=2) for r in rear["rows"]) and len(rear["rows"]) >= 5
    assert rear["rows"][0]["t_s"] == 25 and rear["rows"][-1]["t_s"] == 45  # times count from the recording's start
    # The reference of 66 is the rear view's: the front view is not scored against it.
    assert deepcheck.reference_for(result, 0, rec.references()) is None
    assert deepcheck.reference_for(result, 1, rec.references()) == 66
    text = "\n".join(deepcheck.format_deep(result, rec.references()))
    assert "front camera, from 0 s" in text and "rear camera, from 20 s" in text
    assert text.count("against the reference of 66") == 1 and "within 3 a minute in 100% of moments" in text
    assert "estimated, experimental" in text


def test_a_reference_added_afterwards_goes_with_the_last_view():
    views = [{"start_ms": 0.0}, {"start_ms": 20_000.0}]
    assert deepcheck.reference_for(views, 1, [{"bpm": 70.0, "t_ms": None}]) == 70
    assert deepcheck.reference_for(views, 0, [{"bpm": 70.0, "t_ms": None}]) is None
    assert deepcheck.reference_for(views, 0, [{"bpm": 90.0, "t_ms": 5_000.0}]) == 90
    assert deepcheck.reference_for(views, 1, None) is None


def test_a_recording_without_skin_regions_says_so(tmp_path):
    frames = simulator_frames(15, bpm=72)[0]
    rec = write(tmp_path, {**SIM_HELLO, "regions": None}, frames)
    assert deepcheck.deep(rec, REGIONS) == [] or all(v["found"] is None for v in deepcheck.deep(rec, REGIONS))
    text = "\n".join(deepcheck.format_deep(deepcheck.deep(rec, REGIONS)))
    assert "nothing to follow" in text or "too little face" in text
