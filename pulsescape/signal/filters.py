"""Band-pass filter: keep only the frequencies a heart rate can have.

A signal can be thought of as many slow and fast waves added together. The
pulse is a wave repeating 0.7 to 4 times a second (42 to 240 beats per
minute). Everything else is unwanted:
  - slower changes (below 0.7 Hz): lighting drift, auto-exposure ramps,
    breathing-related shifts, slowly moving your head;
  - faster changes (above 4 Hz): camera noise, tiny tracking wobbles.
A band-pass filter lets the 0.7-4 Hz band through and suppresses the rest.

We use a Butterworth filter (smooth, no ripples in the pass band). Run
forwards and then backwards over the data ("zero-phase"), it doesn't shift
the wave in time, which matters later when comparing pulse timing between
patches. Running backwards needs the whole signal, which is fine for
recordings; the live view (step 7) works on a recent window at a time.
"""

from __future__ import annotations

import numpy as np
from scipy.signal import butter, sosfiltfilt

HR_LOW_HZ = 0.7  # 42 BPM
HR_HIGH_HZ = 4.0  # 240 BPM


def bandpass(
    x: np.ndarray, fs: float, low_hz: float = HR_LOW_HZ, high_hz: float = HR_HIGH_HZ, order: int = 3
) -> np.ndarray:
    """Zero-phase Butterworth band-pass along axis 0."""
    sos = butter(order, [low_hz, high_hz], btype="bandpass", fs=fs, output="sos")
    x = np.asarray(x, dtype=np.float64)
    # sosfiltfilt pads the ends to reduce start-up wobble; very short inputs
    # can't be padded that much.
    padlen = min(3 * (2 * len(sos) + 1), x.shape[0] - 1)
    return sosfiltfilt(sos, x, axis=0, padlen=padlen)


def moving_mean(x: np.ndarray, n: int) -> np.ndarray:
    """Average of the n samples around each point (along axis 0), edges held steady."""
    from scipy.ndimage import uniform_filter1d

    return uniform_filter1d(np.asarray(x, dtype=np.float64), size=max(1, n), axis=0, mode="nearest")
