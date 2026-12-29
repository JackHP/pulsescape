"""Heart rate from a pulse signal, using the spectrum.

The Fourier transform answers: "how much of this signal repeats at each
frequency?" A regular pulse at 72 BPM repeats 1.2 times a second, so its
spectrum has a tall peak at 1.2 Hz (plus a smaller one at 2.4 Hz, because a
pulse wave isn't a perfect sine; that's the "harmonic"). Noise spreads
thinly across all frequencies. So: heart rate = position of the tallest peak
in the 0.7-4 Hz band, times 60.

Sliding window: we look at 10 seconds at a time, step forward 1 second, and
repeat, which gives a heart rate every second that can change over time.

Details that matter:
  - A 10 s window can only tell frequencies apart that differ by ~0.1 Hz
    (6 BPM). Padding the window with zeros before the transform doesn't add
    information but draws the spectrum on a finer grid, so the peak's
    position (and the BPM) is read off to ~0.1 BPM instead of in 6 BPM steps.
  - The window is tapered at its ends (Hann window) so the sudden cut at its
    edges doesn't create fake frequencies.

Signal-to-noise ratio (SNR), our measure of "how clearly is there a pulse
here": power in the heart-rate peak and its harmonic, divided by all other
power in the 0.7-4 Hz band, in decibels. 0 dB = equal; +3 dB = pulse twice
the rest; negative = more noise than pulse. (After de Haan & Jeanne, 2013.)
"""

from __future__ import annotations

from dataclasses import dataclass

import numpy as np

from .filters import HR_HIGH_HZ, HR_LOW_HZ

WINDOW_S = 10.0
STEP_S = 1.0
MIN_VALID_FRACTION = 0.9  # skip windows where >10% of samples sit in gaps


def spectrum(x: np.ndarray, fs: float, min_points: int = 8192) -> tuple[np.ndarray, np.ndarray]:
    """Frequencies (Hz) and power of a Hann-tapered, zero-padded signal."""
    x = np.asarray(x, dtype=np.float64)
    x = (x - x.mean()) * np.hanning(len(x))
    nfft = max(min_points, 1 << int(np.ceil(np.log2(len(x) * 8))))
    power = np.abs(np.fft.rfft(x, nfft)) ** 2
    return np.fft.rfftfreq(nfft, 1.0 / fs), power


def peak_and_snr(x: np.ndarray, fs: float, window_s: float | None = None) -> tuple[float, float]:
    """(heart rate in BPM, SNR in dB) for one stretch of pulse signal."""
    freqs, power = spectrum(x, fs)
    band = (freqs >= HR_LOW_HZ) & (freqs <= HR_HIGH_HZ)
    f0 = freqs[band][np.argmax(power[band])]
    # How wide is a peak? A Hann window of T seconds smears a pure tone over
    # +-2/T Hz, so count that much either side of the peak and its harmonic
    # as "pulse".
    half_width = 2.0 / (window_s or len(x) / fs)
    pulse_bins = (np.abs(freqs - f0) <= half_width) | (np.abs(freqs - 2 * f0) <= half_width)
    signal_power = power[pulse_bins & (freqs >= HR_LOW_HZ - half_width)].sum()
    noise_power = power[band & ~pulse_bins].sum()
    snr_db = 10 * np.log10(signal_power / noise_power) if noise_power > 0 else np.inf
    return float(f0 * 60.0), float(snr_db)


@dataclass
class HeartRateTrack:
    t_s: np.ndarray  # centre time of each window
    bpm: np.ndarray  # NaN where the window wasn't usable
    snr_db: np.ndarray

    def summary(self) -> dict:
        ok = np.isfinite(self.bpm)
        if not ok.any():
            return {"windows": int(len(self.bpm)), "valid": 0}
        b = self.bpm[ok]
        return {
            "windows": int(len(self.bpm)),
            "valid": int(ok.sum()),
            "bpm_median": round(float(np.median(b)), 1),
            "bpm_iqr": round(float(np.percentile(b, 75) - np.percentile(b, 25)), 1),
            "snr_db_median": round(float(np.median(self.snr_db[ok])), 1),
        }


def heart_rate_track(
    pulse: np.ndarray,
    fs: float,
    valid: np.ndarray | None = None,
    window_s: float = WINDOW_S,
    step_s: float = STEP_S,
) -> HeartRateTrack:
    """Heart rate every `step_s` seconds from `window_s`-second windows."""
    n = len(pulse)
    length = int(round(window_s * fs))
    step = max(1, int(round(step_s * fs)))
    valid = np.ones(n, bool) if valid is None else valid
    centres, bpms, snrs = [], [], []
    for start in range(0, max(1, n - length + 1), step):
        stop = min(n, start + length)
        centres.append((start + stop) / 2 / fs)
        if stop - start < length * 0.5 or valid[start:stop].mean() < MIN_VALID_FRACTION:
            bpms.append(np.nan)
            snrs.append(np.nan)
            continue
        bpm, snr = peak_and_snr(pulse[start:stop], fs, window_s=(stop - start) / fs)
        bpms.append(bpm)
        snrs.append(snr)
    return HeartRateTrack(np.array(centres), np.array(bpms), np.array(snrs))
