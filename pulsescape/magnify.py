"""Make the pulse visible in a video: Eulerian colour magnification (Wu et al., 2012).

    .venv\\Scripts\\python.exe -m pulsescape magnify C:\\Users\\you\\Videos\\face.mov

Works on a video file YOU chose to film and copy to the PC (iPhone Camera
app, USB cable). Pulsescape itself still never records or sends video: this
is a separate, opt-in tool, and it refuses to read or write inside
recordings/ (which holds per-frame numbers only).

The idea, in plain words:
 1. Blur and shrink every frame a lot (average 16 x 16 pixel blocks). The
    pulse changes skin colour by well under 1%; a single pixel's noise is
    far bigger, but the average of 256 pixels is steady enough to show it.
 2. For every block, keep only the colour changes that repeat at about the
    heart rate (a band-pass filter over time, like signal/filters.py). Slow
    changes (light drift, auto-exposure) and fast ones (noise) go.
 3. Multiply what's left by a large factor (the "gain", e.g. 80x), blow it
    back up to full size, and add it to the original frame. Skin now visibly
    flushes darker-red with every heartbeat.

The heart rate is found from the video itself (the frequency at which the
most strongly pulsing blocks change), or given with --bpm. Everything that
changes at that rate gets amplified, not just blood: a nod or a flickering
light at the same rate would be amplified too. It's a way of SEEING the
pulse, an exaggeration on purpose; not a measurement, not a diagnosis.

Phone video is compressed, and compression throws away tiny colour changes
first, so expect more noise than in the published demos. Best: a tripod,
steady daylight, HDR video off, highest quality (ProRes if the phone has it).
"""

from __future__ import annotations

from pathlib import Path

import numpy as np
from scipy.signal import butter, sosfiltfilt

from .signal.filters import HR_HIGH_HZ, HR_LOW_HZ, bandpass

BLOCK = 16  # pixels per block side (the paper's "pyramid level 4")
GAIN = 80.0  # how much the heart-rate colour changes are exaggerated
HALF_BAND_HZ = 0.25  # amplify heart rate +- 0.25 Hz (+-15 BPM)
MAX_SECONDS = 120.0  # longer clips need a lot of memory; use --start / --seconds
CHUNK = 4096  # blocks filtered at a time (keeps memory use down)


# --- 1. blur and shrink ------------------------------------------------------------------


def shrink(frame: np.ndarray, block: int = BLOCK) -> np.ndarray:
    """Average block x block squares: (H, W, 3) uint8 -> (H // block, W // block, 3) float32.

    The edge pixels that don't fill a whole block are left out (at most block - 1).
    """
    h, w = frame.shape[0] // block, frame.shape[1] // block
    f = frame[: h * block, : w * block].astype(np.float32)
    return f.reshape(h, block, w, block, 3).mean(axis=(1, 3))


# --- 2. heart rate and the band to amplify ------------------------------------------------


def estimate_heart_rate(small: np.ndarray, fps: float) -> tuple[float | None, float]:
    """Heart rate (BPM) from a shrunken video (N, h, w, 3), and how clearly it shows (0..1).

    Each block's green channel (the colour blood changes most), relative to its
    own average, band-passed to 0.7-4 Hz. Skin blocks share one rhythm; background
    blocks are just noise. So: find each block's strongest frequency and how
    much it stands out, keep the 5% of blocks where it stands out most, and
    average their spectra. The peak of that average is the heart rate.
    "clarity" = the share of that average spectrum's power within +-0.1 Hz of
    the peak (about 0.05 for pure noise; a clear pulse gives 0.3 or more).
    """
    n = small.shape[0]
    if n < fps * 8:
        return None, 0.0  # under 8 s: too short to tell a heart rate apart
    g = small[..., 1].reshape(n, -1).astype(np.float64)
    g = g / np.maximum(g.mean(axis=0, keepdims=True), 1e-6) - 1.0
    g = bandpass(g, fps)
    nfft = max(8192, 1 << (n - 1).bit_length())
    spec = np.abs(np.fft.rfft(g * np.hanning(n)[:, None], n=nfft, axis=0)) ** 2  # (F, blocks)
    freqs = np.fft.rfftfreq(nfft, 1.0 / fps)
    band = (freqs >= HR_LOW_HZ) & (freqs <= HR_HIGH_HZ)
    spec = spec[band]
    freqs = freqs[band]
    total = spec.sum(axis=0) + 1e-30
    near = _near_peak(spec, freqs)
    stand_out = near / total  # per block: share of its power near its own peak
    keep = np.argsort(stand_out)[-max(10, len(stand_out) // 20):]
    mean_spec = (spec[:, keep] / total[keep]).mean(axis=1)
    peak = int(np.argmax(mean_spec))
    window = np.abs(freqs - freqs[peak]) <= 0.1
    clarity = float(mean_spec[window].sum() / mean_spec.sum())
    return float(freqs[peak] * 60.0), clarity


def _near_peak(spec: np.ndarray, freqs: np.ndarray, half_width_hz: float = 0.1) -> np.ndarray:
    """For every column, the power within +-half_width_hz of that column's own peak."""
    df = freqs[1] - freqs[0]
    k = max(1, int(round(half_width_hz / df)))
    cum = np.vstack([np.zeros((1, spec.shape[1])), np.cumsum(spec, axis=0)])
    peak = np.argmax(spec, axis=0)
    lo = np.clip(peak - k, 0, len(freqs))
    hi = np.clip(peak + k + 1, 0, len(freqs))
    cols = np.arange(spec.shape[1])
    return cum[hi, cols] - cum[lo, cols]


def band_for(bpm: float) -> tuple[float, float]:
    """The frequencies to amplify: the heart rate +- HALF_BAND_HZ, kept within 0.5-4.5 Hz."""
    f = bpm / 60.0
    return max(0.5, f - HALF_BAND_HZ), min(4.5, f + HALF_BAND_HZ)


# --- 3. amplify and put back --------------------------------------------------------------


def amplified_changes(small: np.ndarray, fps: float, low_hz: float, high_hz: float,
                      gain: float = GAIN) -> np.ndarray:
    """(N, h, w, 3): each block's colour changes in the low-high band, times gain (in colour levels).

    Zero-phase (forwards and backwards) like the rest of the project, so the
    exaggerated flush lines up in time with the real one.
    """
    n = small.shape[0]
    flat = small.reshape(n, -1)
    out = np.empty(flat.shape, np.float32)
    sos = butter(2, [low_hz, high_hz], btype="bandpass", fs=fps, output="sos")
    padlen = min(3 * (2 * len(sos) + 1), n - 1)
    for start in range(0, flat.shape[1], CHUNK):  # a few thousand blocks at a time: less memory
        part = flat[:, start:start + CHUNK].astype(np.float64)
        out[:, start:start + CHUNK] = sosfiltfilt(sos, part, axis=0, padlen=padlen) * gain
    return out.reshape(small.shape)


def interp_matrix(n_out: int, n_in: int) -> np.ndarray:
    """(n_out, n_in) weights for straight-line (linear) interpolation between sample centres."""
    src = (np.arange(n_out) + 0.5) * n_in / n_out - 0.5
    src = np.clip(src, 0, n_in - 1)
    lo = np.floor(src).astype(int)
    hi = np.minimum(lo + 1, n_in - 1)
    w_hi = src - lo
    m = np.zeros((n_out, n_in), np.float32)
    m[np.arange(n_out), lo] += 1 - w_hi
    m[np.arange(n_out), hi] += w_hi
    return m


class Enlarger:
    """Blow a small (h, w, 3) picture up to (H, W, 3) smoothly: two small matrix products."""

    def __init__(self, h: int, w: int, out_h: int, out_w: int):
        self.rows = interp_matrix(out_h, h)
        self.cols = interp_matrix(out_w, w).T

    def __call__(self, small: np.ndarray) -> np.ndarray:
        return np.stack([self.rows @ small[..., c] @ self.cols for c in range(3)], axis=-1)


def add_changes(frame: np.ndarray, change: np.ndarray) -> np.ndarray:
    """The frame with the exaggerated changes added, as a picture (uint8)."""
    return np.clip(frame.astype(np.float32) + change, 0, 255).astype(np.uint8)


def resize_frame(frame: np.ndarray, out_h: int, out_w: int) -> np.ndarray:
    """A smaller copy of a frame (area-free, linear: fine for viewing)."""
    if frame.shape[:2] == (out_h, out_w):
        return frame
    rows, cols = interp_matrix(out_h, frame.shape[0]), interp_matrix(out_w, frame.shape[1]).T
    f = frame.astype(np.float32)
    return np.clip(np.stack([rows @ f[..., c] @ cols for c in range(3)], axis=-1), 0, 255).astype(np.uint8)


def magnify_frames(frames: np.ndarray, fps: float, bpm: float | None = None, gain: float = GAIN,
                   block: int = BLOCK) -> tuple[np.ndarray, dict]:
    """The whole method on frames held in memory (N, H, W, 3) uint8 (tests, short clips).

    Returns (magnified frames (N, H', W', 3), info). H', W' = H, W cut down to whole blocks.
    """
    small = np.stack([shrink(f, block) for f in frames])
    info = _plan(small, fps, bpm)
    changes = amplified_changes(small, fps, info["low_hz"], info["high_hz"], gain)
    h, w = small.shape[1] * block, small.shape[2] * block
    enlarge = Enlarger(small.shape[1], small.shape[2], h, w)
    out = np.stack([add_changes(f[:h, :w], enlarge(c)) for f, c in zip(frames, changes)])
    return out, info


def _plan(small: np.ndarray, fps: float, bpm: float | None) -> dict:
    found, clarity = estimate_heart_rate(small, fps)
    use = bpm if bpm is not None else found
    if use is None:
        raise ValueError("clip too short to find a heart rate (needs 8 s or more); give --bpm")
    low, high = band_for(use)
    return {"bpm_found": found, "clarity": clarity, "bpm_used": use, "low_hz": low, "high_hz": high}


# --- video files (FFmpeg via imageio-ffmpeg) ---------------------------------------------


def _refuse_recordings(path: Path) -> None:
    from . import config

    root = Path(config.RECORDINGS_DIR).resolve()
    p = Path(path).resolve()
    if p == root or root in p.parents:
        raise ValueError(f"{path}: video never goes in recordings/ (it holds per-frame numbers only)")


def _frames(path: Path, start_s: float, seconds: float | None):
    """(meta, generator of (H, W, 3) uint8 frames) for part of a video file."""
    import imageio_ffmpeg

    # Phone videos are stored sideways with a "rotate" note. We take the frames as
    # stored (so the size FFmpeg reports is the real one) and turn them ourselves.
    input_params = ["-noautorotate"] + (["-ss", f"{start_s:.3f}"] if start_s else [])
    output_params = ["-t", f"{seconds:.3f}"] if seconds else []
    reader = imageio_ffmpeg.read_frames(str(path), pix_fmt="rgb24", input_params=input_params,
                                        output_params=output_params)
    meta = dict(reader.__next__())
    w, h = meta["size"]
    turns = quarter_turns(meta.get("rotate") or 0)
    if turns % 2:
        meta["size"] = (h, w)

    def gen():
        for raw in reader:
            frame = np.frombuffer(raw, np.uint8)
            if frame.size != w * h * 3:
                raise ValueError(f"frame of {frame.size} bytes, expected {w}x{h}x3")
            yield np.rot90(frame.reshape(h, w, 3), turns) if turns else frame.reshape(h, w, 3)

    return meta, gen()


def quarter_turns(rotate_degrees: float) -> int:
    """np.rot90's k for a video's "rotate" note (degrees clockwise to display it upright)."""
    return int(round(-float(rotate_degrees) / 90)) % 4


def magnify_video(path: Path, out: Path | None = None, *, bpm: float | None = None, gain: float = GAIN,
                  start_s: float = 0.0, seconds: float | None = None, scale: float = 0.5,
                  side_by_side: bool = True, block: int = BLOCK, log=print) -> dict:
    """Read a video, magnify the pulse, write an MP4 (original | magnified side by side). Returns info."""
    import imageio_ffmpeg

    path = Path(path)
    out = Path(out) if out else path.with_name(path.stem + "-magnified.mp4")
    _refuse_recordings(path)
    _refuse_recordings(out)
    if seconds is None or seconds > MAX_SECONDS:
        seconds = MAX_SECONDS

    # Pass 1: the shrunken video (small enough to keep whole: ~100 MB per minute at 1080p).
    meta, frames = _frames(path, start_s, seconds)
    fps = float(meta.get("fps") or 30.0)
    small = np.stack([shrink(f, block) for f in frames])
    n = len(small)
    log(f"{path.name}: {meta['size'][0]}x{meta['size'][1]} at {fps:g} fps, {n} frames ({n / fps:.1f} s)")
    info = _plan(small, fps, bpm)
    found = info["bpm_found"]
    log(f"heart rate found in the video: {found:.0f} BPM (clarity {info['clarity']:.2f}; "
        f"pure noise ~0.05, clear >= 0.3)" if found else "no heart rate found")
    if bpm is None and info["clarity"] < 0.15:
        log("  warning: no clear heartbeat in this clip; the result may show mostly noise "
            "(try a steadier clip, or give --bpm)")
    log(f"amplifying {info['low_hz']:.2f}-{info['high_hz']:.2f} Hz x{gain:g}")
    changes = amplified_changes(small, fps, info["low_hz"], info["high_hz"], gain)
    del small

    # Pass 2: read again, add the enlarged changes, write.
    h_full, w_full = changes.shape[1] * block, changes.shape[2] * block
    out_h, out_w = (int(round(h_full * scale)) // 2 * 2, int(round(w_full * scale)) // 2 * 2)
    enlarge = Enlarger(changes.shape[1], changes.shape[2], out_h, out_w)
    size = (out_w * (2 if side_by_side else 1), out_h)
    writer = imageio_ffmpeg.write_frames(str(out), size, fps=fps, codec="libx264", quality=8,
                                         macro_block_size=2)
    writer.send(None)  # start FFmpeg
    try:
        _, frames = _frames(path, start_s, seconds)
        for k, frame in enumerate(frames):
            if k >= len(changes):
                break
            small_frame = resize_frame(frame[:h_full, :w_full], out_h, out_w)
            magnified = add_changes(small_frame, enlarge(changes[k]))
            picture = np.concatenate([small_frame, magnified], axis=1) if side_by_side else magnified
            writer.send(np.ascontiguousarray(picture))
    finally:
        writer.close()
    log(f"wrote {out} ({'original | magnified' if side_by_side else 'magnified'}, {size[0]}x{size[1]})")
    return {**info, "frames": n, "fps": fps, "out": str(out)}
