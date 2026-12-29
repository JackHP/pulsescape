"""Step 6: signal processing, checked on synthetic signals where the answer is known."""

import numpy as np
import pytest

from pulsescape.signal.analyze import FACE, PatchSeries, analyze_series
from pulsescape.signal.artifacts import brightness_jumps
from pulsescape.signal.filters import bandpass
from pulsescape.signal.heart_rate import heart_rate_track, peak_and_snr
from pulsescape.signal.methods import METHODS
from pulsescape.signal.resample import resample_uniform
from pulsescape.synthetic import BLOOD, SKIN, skin_colour

FS = 30.0


def frame_times(seconds, rng, fps=29.97, jitter_ms=1.2):
    t = np.arange(0, seconds, 1 / fps) * 1000
    return t + rng.normal(0, jitter_ms, len(t))  # real frames wobble by ~1 ms


def method_bpm(method, t_ms, rgb):
    t, grid, valid = resample_uniform(t_ms, rgb, FS)
    pulse = bandpass(METHODS[method](grid, FS), FS)
    return heart_rate_track(pulse, FS, valid).summary()


# --- building blocks --------------------------------------------------------------

def test_resampling_puts_uneven_frames_on_an_even_grid_and_marks_gaps():
    rng = np.random.default_rng(1)
    t = frame_times(10, rng)
    t = np.delete(t, range(100, 115))  # half a second missing
    values = 2.0 * t / 1000 + 5  # a straight line survives interpolation exactly
    grid, out, valid = resample_uniform(t, values, FS)
    assert np.allclose(np.diff(grid), 1 / FS)
    assert np.allclose(out, 2.0 * (grid + t[0] / 1000) + 5)  # grid counts from the first frame
    gap = (grid > (t[99] - t[0]) / 1000) & (grid < (t[100] - t[0]) / 1000)
    assert not valid[gap].any() and valid[~gap].all()


def test_bandpass_keeps_heart_rates_and_removes_drift_and_noise():
    t = np.arange(0, 60, 1 / FS)
    middle = slice(300, -300)
    for hz, keep in [(1.2, True), (3.0, True), (0.1, False), (8.0, False)]:
        out = bandpass(np.sin(2 * np.pi * hz * t), FS)
        amplitude = np.abs(out[middle]).max()
        assert (amplitude > 0.9) if keep else (amplitude < 0.05), hz


def test_heart_rate_reads_a_clean_pulse_to_a_fraction_of_a_beat():
    t = np.arange(0, 10, 1 / FS)
    bpm, snr = peak_and_snr(np.sin(2 * np.pi * 1.25 * t), FS)
    assert bpm == pytest.approx(75.0, abs=0.3)
    assert snr > 20
    noise_bpm, noise_snr = peak_and_snr(np.random.default_rng(0).normal(size=300), FS)
    assert noise_snr < 0  # pure noise: no clear pulse


# --- the methods on realistic synthetic skin ----------------------------------------

@pytest.mark.parametrize("method", ["pos", "chrom", "green"])
def test_every_method_finds_the_pulse_when_sitting_still(method):
    rng = np.random.default_rng(7)
    t = frame_times(60, rng)
    s = method_bpm(method, t, skin_colour(t, rng, bpm=72))
    assert s["bpm_median"] == pytest.approx(72, abs=1.5)
    assert s["snr_db_median"] > 0


def test_pos_and_chrom_ignore_head_bob_that_fools_green():
    """Brightness changes at 90 BPM, 4x stronger than the 72 BPM pulse.

    They change R, G and B equally, so POS and CHROM cancel them; GREEN
    can't tell them from a pulse. This is why POS is the main method.
    """
    rng = np.random.default_rng(3)
    t = frame_times(60, rng)
    rgb = skin_colour(t, rng, bpm=72, bob_bpm=90, bob=0.016)
    assert method_bpm("pos", t, rgb)["bpm_median"] == pytest.approx(72, abs=1.5)
    assert method_bpm("chrom", t, rgb)["bpm_median"] == pytest.approx(72, abs=1.5)
    assert method_bpm("green", t, rgb)["bpm_median"] == pytest.approx(90, abs=1.5)


def test_heart_rate_follows_a_change_over_time():
    rng = np.random.default_rng(5)
    t = frame_times(90, rng)
    seconds = t / 1000
    bpm = np.where(seconds < 45, 95.0, 75.0)
    phase = 2 * np.pi * np.cumsum(bpm / 60 * np.gradient(seconds))  # beat timing follows the rate
    rel = 1 + 0.004 * np.sin(phase)[:, None] * BLOOD / BLOOD.mean()
    rgb = SKIN * rel + rng.normal(0, 0.15, (len(t), 3))
    _, grid, valid = resample_uniform(t, rgb, FS)
    track = heart_rate_track(bandpass(METHODS["pos"](grid, FS), FS), FS, valid)
    early = track.bpm[(track.t_s > 10) & (track.t_s < 35)]
    late = track.bpm[(track.t_s > 55) & (track.t_s < 80)]
    assert np.median(early) == pytest.approx(95, abs=1.5)
    assert np.median(late) == pytest.approx(75, abs=1.5)


# --- artifacts and the full analysis -----------------------------------------------------

def test_brightness_jumps_common_and_single_patch():
    rgb = np.tile(SKIN, (100, 3, 1)).astype(float)
    rgb[40:] *= 1.03  # exposure step: all patches, same frame
    rgb[70:, 1] *= 1.06  # one patch only (a hand, hair, movement)
    common, patch = brightness_jumps(rgb)
    assert np.flatnonzero(common).tolist() == [40]
    assert np.flatnonzero(patch[:, 1]).tolist() == [70]
    assert not patch[:, [0, 2]].any()


def test_full_analysis_on_three_patches_with_a_face_lost_for_a_while():
    rng = np.random.default_rng(11)
    t = frame_times(60, rng)
    rgb = np.stack([skin_colour(t, rng, bpm=66) for _ in range(3)], axis=1)
    usable = np.ones(len(t), bool)
    usable[900:1000] = False  # face lost for ~3 s
    series = PatchSeries(["forehead", "cheek_right", "cheek_left"], t, rgb,
                         np.full((len(t), 3), 5000), usable)
    a = analyze_series(series, "pos")
    for name in [*series.patch_ids, FACE]:
        s = a.tracks[name].summary()
        assert s["bpm_median"] == pytest.approx(66, abs=1.5), name
        assert s["valid"] < s["windows"]  # windows spanning the gap are skipped
    # Pooling all patches averages away more noise than any single patch.
    assert a.tracks[FACE].summary()["snr_db_median"] >= max(
        a.tracks[p].summary()["snr_db_median"] for p in series.patch_ids
    ) - 0.5


def pos_one_window_at_a_time(rgb, fs, window_s=1.6):
    """The textbook POS loop, kept as a reference for the fast version."""
    n, length = len(rgb), int(round(window_s * fs))
    projection = np.array([[0.0, 1.0, -1.0], [-2.0, 1.0, 1.0]])
    out, cover = np.zeros(n), np.zeros(n)
    for start in range(n - length + 1):
        rel = rgb[start:start + length] / rgb[start:start + length].mean(axis=0)
        s1, s2 = projection @ rel.T
        h = s1 + (s1.std() / s2.std()) * s2
        out[start:start + length] += h - h.mean()
        cover[start:start + length] += 1
    return out / cover


def test_fast_pos_matches_the_textbook_loop():
    rng = np.random.default_rng(2)
    t = frame_times(20, rng)
    rgb = skin_colour(t, rng)
    fast = METHODS["pos"](rgb, FS, chunk=97)  # small chunks to exercise chunk edges
    np.testing.assert_allclose(fast, pos_one_window_at_a_time(rgb, FS), rtol=1e-9, atol=1e-12)
