"""Never show a heart rate the data doesn't support, and never show an old one as live.

Each test reproduces a failure found in a review of the code.
"""

import asyncio
import dataclasses
import json
import threading

import numpy as np
import pytest

from pulsescape import hub as hub_module
from pulsescape.hub import Hub
from pulsescape.pipeline import MIN_SECONDS, LivePipeline, compute
from pulsescape.signal.heart_rate import WINDOW_S
from pulsescape.simulate import canonical_landmarks, fake_frame
from pulsescape.synthetic import BLOOD
from tests.simphone import FPS, IDS, synthetic_frames
from tests.test_step7 import FakeViewer

SKIN = np.array([180.0, 120.0, 100.0])


def fill(frames):
    pipe = LivePipeline(IDS)
    for f in frames:
        pipe.add(f)
    return pipe


def static_frames(seconds, colours=None, counts=None):
    """Frames whose patch colours never change (no pulse at all), unless given per frame."""
    lm = canonical_landmarks()
    out = []
    for i in range(int(seconds * FPS)):
        rgb = colours(i) if colours else np.tile(SKIN, (len(IDS), 1))
        f = fake_frame(i, i * 1000 / FPS, i * 1000 / FPS + 5, rgb, lm)
        if counts:
            f = dataclasses.replace(f, patch_count=np.asarray(counts(i), np.uint32))
        out.append(f)
    return out


# --- no estimate without support ------------------------------------------------------

def test_constant_colours_give_no_heart_rate():
    result = compute(fill(static_frames(15)).snapshot(), "pos")
    assert result["series"]["face"]["bpm"] is None  # was 42.2 BPM (the bottom of the band)
    assert result["problem"] == "no_signal"


def test_changing_patch_sizes_cannot_fake_a_whole_face_pulse():
    # No patch's colour changes, but patch 1 (a different colour) grows and
    # shrinks at 1.5 Hz. A pixel-weighted average changes colour with it.
    other = SKIN * (1 + 0.1 * BLOOD)
    colours = lambda i: np.stack([other, SKIN, SKIN])
    counts = lambda i: [5000 + 4000 * np.sin(2 * np.pi * 1.5 * i / FPS), 5000, 5000]
    result = compute(fill(static_frames(15, colours, counts)).snapshot(), "pos")
    for m, v in result["compare"].items():
        assert v["bpm"] is None, f"{m} read {v['bpm']} BPM from patch-size changes"  # was 90.1 BPM / 32 dB


def test_whole_face_still_reads_a_real_pulse():
    result = compute(fill(synthetic_frames(20)).snapshot(), "pos")
    assert result["series"]["face"]["bpm"] == pytest.approx(72, abs=2)
    assert result["series"]["face"]["snr_db"] > 10


def test_a_sudden_colour_step_gives_no_estimate():
    step = lambda i: np.tile(SKIN * (1 + (0.05 * BLOOD / BLOOD.max() if i >= 12 * FPS else 0)), (len(IDS), 1))
    result = compute(fill(static_frames(15, step)).snapshot(), "pos")
    assert result["problem"] == "jump"
    assert result["series"]["face"]["bpm"] is None


def test_the_first_estimate_waits_for_a_full_window_plus_margin():
    assert MIN_SECONDS >= WINDOW_S + 2  # the screen says "newest 10 s"; the filter needs settling room
    early = compute(fill(synthetic_frames(MIN_SECONDS - 1)).snapshot(), "pos")
    assert early["status"] == "warming_up"


# --- bad input can't freeze or bloat the pipeline ------------------------------------------

def test_nan_colours_are_treated_as_unusable_and_never_sent():
    frames = synthetic_frames(20)
    frames[-1] = dataclasses.replace(frames[-1], patch_rgb=np.full((len(IDS), 3), np.nan, np.float32))
    result = compute(fill(frames).snapshot(), "pos")
    json.dumps(result, allow_nan=False)  # was NaN in the waveform: browsers can't parse it
    assert result["series"]["face"]["bpm"] == pytest.approx(72, abs=2)


def test_repeated_timestamps_are_ignored_and_dont_count_as_fresh():
    frames = synthetic_frames(20)
    now = [100.0]
    hub = Hub(clock=lambda: now[0])
    hub.viewers.add(FakeViewer([]))
    hub.phone_session("s1", "rec1", {}, IDS, None)
    for f in frames:
        hub.phone_frame("s1", f)
    size = len(hub.pipeline.snapshot().t_ms)
    now[0] += 5
    for _ in range(1000):
        hub.phone_frame("s1", frames[-1])  # the same frame again and again
    assert len(hub.pipeline.snapshot().t_ms) == size  # was 1,600 frames and growing
    assert asyncio.run(hub.update())["status"] == "no_frames"  # was a fresh-looking 72.1 BPM


def test_a_clock_jump_backwards_restarts_the_buffer_instead_of_stretching_it():
    frames = synthetic_frames(20)
    pipe = fill(frames[:300])
    jumped = dataclasses.replace(frames[300], t_capture_ms=-60_000.0)
    assert pipe.add(jumped)
    snap = pipe.snapshot()
    assert len(snap.t_ms) == 1  # was an ~80 s span inside a "20 s" buffer
    assert pipe.add(dataclasses.replace(frames[301], t_capture_ms=-60_000.0 + 33.3))


# --- results that went out of date while being computed ---------------------------------

def run_update_while(hub, change, monkeypatch):
    """Run hub.update() but make `change` happen while the maths is still running."""
    gate = threading.Event()
    real = hub_module.compute

    def slow_compute(snap, method):
        gate.wait(5)
        return real(snap, method)

    monkeypatch.setattr(hub_module, "compute", slow_compute)

    async def scenario():
        task = asyncio.create_task(hub.update())
        await asyncio.sleep(0.05)
        change()
        gate.set()
        return await task

    return asyncio.run(scenario())


def ready_hub():
    hub = Hub()
    page = FakeViewer([])
    hub.viewers.add(page)
    hub.phone_session("A", "recA", {}, IDS, None)
    for f in synthetic_frames(14):
        hub.phone_frame("A", f)
    return hub, page


def test_a_result_computed_for_a_source_that_was_replaced_is_dropped(monkeypatch):
    hub, page = ready_hub()
    result = run_update_while(hub, lambda: hub.phone_session("B", "recB", {}, IDS, None), monkeypatch)
    assert result is None  # was A's 72.1 BPM labelled as B, which had no frames yet
    assert not [m for m in page.sent if m.get("status") == "ok"]


def test_a_result_finishing_after_a_disconnect_is_dropped(monkeypatch):
    hub, page = ready_hub()
    result = run_update_while(hub, lambda: hub.phone_disconnected("A", still_active=False), monkeypatch)
    assert result is None
    assert not [m for m in page.sent if m.get("status") == "ok"]


# --- the same frames always give the same view, whatever happened in between --------------

def test_a_session_keeps_its_data_when_another_takes_over_and_it_comes_back():
    a = synthetic_frames(14)
    hub = Hub()
    hub.phone_session("A", "recA", {}, IDS, None)
    for f in a[:240]:
        hub.phone_frame("A", f)
    hub.phone_session("B", "recB", {}, IDS, None)  # another phone takes over the view
    for f in a[240:300]:
        hub.phone_frame("A", f)  # A keeps sending (and recording) meanwhile
    hub.phone_session("A", "recA", {}, IDS, None)  # A reconnects
    for f in a[300:]:
        hub.phone_frame("A", f)
    # Exactly what a replay of A's recording builds: all of A's frames, in order.
    expected = fill(a).snapshot()
    got = hub.pipeline.snapshot()
    assert np.array_equal(got.t_ms, expected.t_ms) and np.array_equal(got.rgb, expected.rgb)
