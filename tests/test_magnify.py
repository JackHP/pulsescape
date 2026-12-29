"""Eulerian colour magnification (pulsescape/magnify.py) on synthetic video with a known pulse."""

import numpy as np
import pytest

from pulsescape import config
from pulsescape.magnify import (
    Enlarger, band_for, estimate_heart_rate, interp_matrix, magnify_frames, quarter_turns, shrink,
)

FPS = 30.0
H, W = 160, 240  # 10 x 15 blocks of 16 px


def face_mask():
    y, x = np.mgrid[0:H, 0:W]
    return ((x - W / 2) / (W * 0.28)) ** 2 + ((y - H / 2) / (H * 0.42)) ** 2 <= 1


def synthetic_video(seconds=15, bpm=72.0, pulse=0.005, noise=2.0, seed=0):
    """A face-shaped area whose colour pulses (darker green with more blood), on a still background."""
    rng = np.random.default_rng(seed)
    n = int(seconds * FPS)
    t = np.arange(n) / FPS
    wave = np.sin(2 * np.pi * bpm / 60 * t)  # +1 = most blood
    skin = np.array([190.0, 130.0, 110.0])
    blood = np.array([0.33, 0.77, 0.53])  # relative darkening per channel (green most)
    frames = np.empty((n, H, W, 3), np.uint8)
    mask = face_mask()
    for i in range(n):
        f = np.full((H, W, 3), 90.0)
        f[mask] = skin * (1 - pulse * wave[i] * blood / blood.mean())
        f += rng.normal(0, noise, f.shape)
        frames[i] = np.clip(np.round(f), 0, 255)
    return frames, wave


def test_shrink_averages_blocks():
    frame = np.arange(32 * 48 * 3, dtype=np.uint8).reshape(32, 48, 3)
    small = shrink(frame, 16)
    assert small.shape == (2, 3, 3)
    np.testing.assert_allclose(small[1, 2], frame[16:32, 32:48].reshape(-1, 3).mean(axis=0))
    assert shrink(np.zeros((40, 50, 3), np.uint8), 16).shape == (2, 3, 3)  # partial blocks left out


def test_enlarging_keeps_flat_flat_and_ramps_straight():
    assert np.allclose(interp_matrix(160, 10).sum(axis=1), 1)  # weights always add up to 1
    flat = Enlarger(10, 15, 160, 240)(np.full((10, 15, 3), 7.0))
    assert np.allclose(flat, 7.0)
    ramp = np.repeat(np.arange(15, dtype=np.float32)[None, :, None], 10, axis=0).repeat(3, axis=2)
    row = Enlarger(10, 15, 160, 240)(ramp)[80, :, 0]
    assert np.all(np.diff(row) >= 0) and row[0] == 0 and row[-1] == 14


def test_the_heart_rate_is_found_in_the_video():
    frames, _ = synthetic_video(bpm=72)
    small = np.stack([shrink(f) for f in frames])
    bpm, clarity = estimate_heart_rate(small, FPS)
    assert bpm == pytest.approx(72, abs=2) and clarity > 0.3
    noise_only, _ = synthetic_video(pulse=0.0, seed=1)
    _, clarity = estimate_heart_rate(np.stack([shrink(f) for f in noise_only]), FPS)
    assert clarity < 0.15  # nothing pulses: says so


def test_magnified_skin_pulses_gain_times_harder_and_in_step():
    frames, wave = synthetic_video()
    out, info = magnify_frames(frames, FPS, gain=50)
    assert info["bpm_used"] == pytest.approx(72, abs=2)
    mask = face_mask()
    inner = mask & np.roll(mask, 24, axis=0) & np.roll(mask, -24, axis=0)  # away from the face's edge
    g_in = frames[..., 1][:, inner].mean(axis=1)
    g_out = out[..., 1][:, inner].astype(float).mean(axis=1)
    keep = slice(60, -60)  # 2 s in from each end (the filter settles there)
    change_in = g_in[keep] - g_in[keep].mean()
    change_out = g_out[keep] - g_in[keep]  # what magnification added
    slope = np.dot(change_out, change_in) / np.dot(change_in, change_in)
    assert slope == pytest.approx(50, rel=0.15)  # x50 (sign: more blood = darker, as in the input)
    assert np.corrcoef(change_out, -wave[keep])[0, 1] > 0.95  # in step with the real pulse
    # Background more than 2 blocks from the face stays (nearly) still. Nearer, blocks that
    # straddle the face's edge carry some of its pulse: a soft halo, as in the published method.
    y, x = np.mgrid[0:H, 0:W]
    far = ((x - W / 2) / (W * 0.28 + 32)) ** 2 + ((y - H / 2) / (H * 0.42 + 32)) ** 2 > 1
    bg_added = out[..., 1][:, far].astype(float).mean(axis=1) - frames[..., 1][:, far].mean(axis=1)
    assert np.abs(bg_added[keep]).max() < 1.0


def test_band_around_the_heart_rate():
    assert band_for(72) == pytest.approx((0.95, 1.45))
    assert band_for(30)[0] == 0.5 and band_for(300)[1] == 4.5


def test_quarter_turns_for_phone_videos():
    assert [quarter_turns(d) for d in (0, 90, -90, 180, 270)] == [0, 3, 1, 2, 1]


def test_video_never_goes_in_recordings(tmp_path):
    from pulsescape.magnify import _refuse_recordings

    _refuse_recordings(tmp_path / "face.mov")  # anywhere else: fine
    with pytest.raises(ValueError, match="recordings"):
        _refuse_recordings(config.RECORDINGS_DIR / "2026-01-01_00-00-00" / "face.mov")


def test_cli_passes_its_options(monkeypatch, tmp_path):
    from pulsescape.__main__ import main

    seen = {}
    monkeypatch.setattr("pulsescape.magnify.magnify_video", lambda path, out, **kw: seen.update(path=path, out=out, **kw))
    main(["magnify", str(tmp_path / "face.mov"), "--bpm", "70", "--gain", "120", "--start", "5", "--seconds", "30"])
    assert seen["bpm"] == 70 and seen["gain"] == 120 and seen["start_s"] == 5 and seen["seconds"] == 30
    assert seen["out"] is None and seen["side_by_side"]


def test_a_real_video_file_round_trip(tmp_path):
    """Writes a synthetic clip with FFmpeg, magnifies it, reads the result back."""
    imageio_ffmpeg = pytest.importorskip("imageio_ffmpeg")
    from pulsescape.magnify import magnify_video

    frames, _ = synthetic_video(seconds=12)
    clip = tmp_path / "face.mp4"
    writer = imageio_ffmpeg.write_frames(str(clip), (W, H), fps=FPS, codec="libx264", quality=10,
                                         macro_block_size=16)
    writer.send(None)
    for f in frames:
        writer.send(np.ascontiguousarray(f))
    writer.close()
    info = magnify_video(clip, scale=1.0, log=lambda *a: None)
    assert info["bpm_found"] == pytest.approx(72, abs=3)
    reader = imageio_ffmpeg.read_frames(info["out"])
    meta = next(reader)
    assert tuple(meta["size"]) == (2 * W, H)  # original | magnified
    out = np.stack([np.frombuffer(raw, np.uint8).reshape(H, 2 * W, 3) for raw in reader])
    assert len(out) == len(frames)
    mask = face_mask()
    left = out[:, :, :W, 1][:, mask].astype(float).mean(axis=1)
    right = out[:, :, W:, 1][:, mask].astype(float).mean(axis=1)
    assert np.std(right[60:-60] - right[60:-60].mean()) > 5 * np.std(left[60:-60] - left[60:-60].mean())
