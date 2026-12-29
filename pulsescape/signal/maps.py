"""Pulse map: how strongly, and how late, each skin region pulses with the heartbeat.

Phase 1 found a heart rate from three big patches. A small region (a few
hundred pixels) is far too noisy for that on its own. But it doesn't need
to find the heartbeat: the whole face already gives a clean one, the
"reference". For each region we only ask "how much does your colour move
in step with this known beat, and how late?". Knowing the rhythm in
advance and averaging over 20-30 seconds picks a tiny pulse out of a lot of
noise: a "lock-in" measurement, like picking out one voice when you
already know the tune.

The steps, for the newest MAP_WINDOW_S seconds of frames:

 1. Even 30 Hz grid (resample.py), as in Phase 1.
 2. Reference heartbeat: the calm regions pooled into one whole-face colour
    (pool.py), turned into a pulse with POS (methods.py), band-passed;
    "calm" = not disturbed: a region whose colour swings far more than its
    pixel count explains (talking or chewing moves the lower face, a hand
    passes over a cheek) is left out, or it would drown the heartbeat of
    the rest (found on a real face);
    heart rate and SNR from its spectrum (heart_rate.py). If the whole face
    shows no clear heartbeat, we stop: nothing can "follow" a beat that
    isn't there, and no region gets a strength.
 3. Pulse colour: how a heartbeat changes the face's red, green and blue
    (mostly green; measured by comparing the pooled colour with the
    reference). Each region's colour, relative to its own average, is then
    turned into ONE number per frame with fixed weights w that
      - let the pulse colour through at exactly 1 (so the number is "how
        much darker than usual, in % of brightness": positive = more blood),
      - give exactly 0 for any change that's equal in R, G and B
        (brightness: camera exposure, light flicker, head bob), and
      - among all weights doing both, add the least sensor noise.
    Why not POS for every region, like Phase 1? POS re-tunes its colour
    balance every 1.6 s from the data. In a small, noisy region that
    balance is decided mostly by the noise, so the pulse comes out
    sometimes larger, sometimes smaller: strengths would be biased. Fixed
    weights, worked out once from the clean pooled face, treat every
    region exactly alike.
 4. Lock-in: the reference, narrowed to frequencies near the heart rate,
    becomes a clock hand going round once per beat (its "phase", from the
    Hilbert transform). Each region's signal, narrowed the same way, is
    fitted as  a * cos(phase) + b * sin(phase):
      strength = sqrt(a^2 + b^2)   how big the in-step pulse is,
      delay    = angle(a, b)       how far behind the clock it runs,
                 turned into milliseconds via the heart rate.
    The part of the signal the fit can't explain is the noise; from it we
    get each strength's and delay's uncertainty (one standard deviation).
    The clock hand follows the real heartbeat, so a heart rate that drifts
    during the window (it always does a little) doesn't blur the result.
 5. Average heartbeat per region: cut the signal at every reference beat
    (peak to peak), stretch each beat to BEAT_SAMPLES points, average. Many
    beats averaged makes the noise shrink, so the shape becomes visible.
 6. Confidence per region (pulsescape/confidence) and left/right symmetry
    (symmetry.py).
 7. "Weak": a region that is not trusted only because its pulse is too
    small to follow, though it was measured well (weaker_than_the_rest
    below). The viewer may draw it as "pulses less than the rest of this
    face" instead of "not trusted".

Strength is the size of the heartbeat's main wave (the "fundamental", at
the heart rate itself), in % of the region's brightness: 0.4 means the
skin gets 0.4% darker and 0.4% lighter than usual with each beat. The
smaller extra wave at twice the heart rate (the pulse's shape) isn't
counted.

Honesty rules, as in pipeline.py: no estimate without support (warming up
until MAP_NEEDED_S seconds of data; no strengths at all without a clear
reference heartbeat; no delay for regions without a clear pulse), never NaN
in the result (None where unknown). These are estimates from an
experimental setup, not measurements of blood flow and never a diagnosis.
"""

from __future__ import annotations

import math

import numpy as np
from scipy.signal import butter, find_peaks, hilbert, sosfiltfilt, sosfreqz

from ..confidence import SHOW_THRESHOLD, score_regions
from ..confidence.score import FOLLOW_Z, STEP_DEG
from .filters import bandpass
from .heart_rate import peak_and_snr
from .methods import pos
from .pool import pool_face
from .resample import resample_uniform
from .symmetry import compare_sides, pair_order

MAP_WINDOW_S = 30.0  # the map uses the newest 30 s of frames
MAP_NEEDED_S = 20.0  # and waits for 20 s of usable data before the first map
BEAT_SAMPLES = 32  # points per averaged heartbeat
EDGE_S = 1.0  # ignore 1 s at each end of the window: filters wobble there
# The heart rate always drifts a little over 30 s (breathing alone moves it
# by several BPM), which smears its peak in the spectrum. So the SNR counts
# +-0.2 Hz (+-12 BPM) around the peak as heartbeat: the same width Phase 1's
# 10 s windows use (heart_rate.peak_and_snr with window_s = 10).
PEAK_WIDTH_S = 10.0
# Whole-face heartbeat must stand this far above the noise (that SNR, over
# the window). Pure noise over 20-30 s stayed below 0 dB in 120 simulated
# windows (highest -0.1 dB; tests/test_p2_maps.py checks it), so 2 dB
# leaves a margin. A real face gave +4 dB over 10 s windows in Phase 1
# with 3 patches; ~80 regions pool more skin than that.
MIN_REFERENCE_SNR_DB = 2.0
MIN_PULSE_RMS = 1e-5  # as pipeline.py: below this there's no signal at all, just rounding
NARROW_HALF_WIDTH_HZ = 0.4  # lock-in band: heart rate +- 0.4 Hz (+-24 BPM: room for the rate to drift)
DELAY_MIN_Z = 3.0  # give a delay only where the pulse is at least 3x its noise
MIN_BEATS = 5  # fewer clean beats than this: no average heartbeat
CALM_SWING = 2.0  # a region joins the reference if it swings at most 2x as much as the calm quarter
MIN_CALM_REGIONS = 10  # fewer calm regions than this: pool them all (nothing better to choose)
# "Weak" regions (weaker_than_the_rest):
WEAK_MIN_QUALITY = 0.9  # enough pixels, facing the camera, still, not clipped, colour not disturbed
WEAK_Z = 3.0  # its pulse must be below the typical one by 3 of its own noise widths
WEAK_CLEAR_Z = sum(FOLLOW_Z) / 2  # 4: a swing this far above its noise is "clear" (confidence's own halfway point)
WEAK_MIN_SHARE = 1 / 3  # "typical" needs at least a third of the face trusted
# How the colours change with more blood (relative R, G, B; Wang et al. 2017):
# used only if the pooled face doesn't give a usable pulse colour itself.
FALLBACK_PULSE_COLOUR = np.array([-0.33, -0.77, -0.53]) / (0.33 + 0.77 + 0.53) * 3

WARMING_UP = "warming up"


# --- result helpers -----------------------------------------------------------------------

def _num(x, digits: int):
    """A float for JSON: None if missing or not finite (never NaN in the result)."""
    if x is None:
        return None
    x = float(x)
    return round(x, digits) if math.isfinite(x) else None


def _window_mean(values, rows: np.ndarray):
    """Mean over the window's frames of an optional per-frame array, ignoring unknown values."""
    if values is None:
        return None
    v = np.asarray(values, dtype=np.float64)[rows]
    if v.size == 0 or not np.isfinite(v).any():
        return None
    with np.errstate(invalid="ignore"):
        m = np.nanmean(v, axis=0)
    return m


def _result(status: str, seconds: float, window_s: float, regions, pixels, scores=None,
            per_region=None, bpm=None, snr_db=None, symmetry=None, reference_regions=None, weak=None) -> dict:
    """Assemble the result dict in the contract's shape (docs/phase2-contracts.md section 3)."""
    out_regions = []
    for k, r in enumerate(regions):
        entry = {"id": r.id, "strength": None, "strength_err": None, "delay_ms": None, "delay_err_ms": None,
                 "correlation": None, "confidence": 0.0, "reasons": [WARMING_UP] if status != "ok" else [],
                 "pixels": int(pixels[k]), "beat": None, "weak": bool(weak[k]) if weak is not None else False}
        if per_region is not None:
            entry.update(per_region[k])
        if scores is not None:
            entry["confidence"] = round(float(scores.confidence[k]), 3)
            entry["reasons"] = list(scores.reasons[k])
        out_regions.append(entry)
    if symmetry is None:
        symmetry = {
            "pairs": [{"right": regions[i].id, "left": regions[j].id, "ratio": None, "ratio_err": None,
                       "significant": False} for i, j in pair_order(regions)],
            "index": None, "index_err": None, "significant": False,
        }
    return {
        "status": status,
        "seconds": round(float(seconds), 1),
        "needed": MAP_NEEDED_S,
        "window_s": float(window_s),
        "bpm": _num(bpm, 1),
        "reference_snr_db": _num(snr_db, 1),
        "reference_regions": reference_regions,  # how many calm regions made the reference
        "beat_samples": BEAT_SAMPLES,
        "regions": out_regions,
        "symmetry": symmetry,
    }


# --- the maths ----------------------------------------------------------------------------

def colour_swing(grid: np.ndarray, valid: np.ndarray, pixels: np.ndarray, fs: float) -> np.ndarray:
    """How much each region's colour (not brightness) swings at heartbeat-like speeds, vs the calm ones.

    Each region's R, G, B relative to its own averages, minus their mean (so a
    change of brightness, equal in all three, counts for nothing: POS and the
    region weights cancel those anyway); band-passed to 0.7-4 Hz; RMS. Times
    sqrt(pixels), because the noise of an average of n pixels shrinks as
    1/sqrt(n): that puts big and small regions on one scale. Divided by the
    25th percentile over all regions, so the calmest quarter is the
    yardstick: 1 = as calm as they are. The pulse itself adds little (about
    0.1%); a hand, an opening mouth or a coloured shadow adds several %.
    """
    n_reg = grid.shape[1]
    use = np.asarray(valid, dtype=bool).copy()
    edge = int(round(EDGE_S * fs))
    use[:edge] = False
    use[len(use) - edge:] = False
    if use.sum() < fs:
        return np.ones(n_reg)
    rel = grid / grid[use].mean(axis=0) - 1.0  # (M, R, 3)
    chroma = rel - rel.mean(axis=2, keepdims=True)
    band = bandpass(chroma.reshape(len(chroma), -1), fs).reshape(chroma.shape)
    rms = np.sqrt((band[use] ** 2).mean(axis=(0, 2)))
    z = rms * np.sqrt(np.maximum(np.asarray(pixels, dtype=np.float64), 1.0))
    yardstick = np.percentile(z, 25)
    return z / yardstick if yardstick > 0 else np.ones(n_reg)


def weaker_than_the_rest(amp, amp_err, strength, z, phase_rad, scores) -> np.ndarray:
    """Which regions were measured well and still pulse less than the rest of this face: (R,) bool.

    A region is "not trusted" when it doesn't clearly follow the heartbeat.
    That covers two very different cases:
      - it could not be measured (few pixels, turned away, moving, noisy), or
      - it was measured fine and its pulse really is small (chilled skin, a
        cheek pressed by a hand): not trusted BECAUSE there is little to follow.
    The second is an answer, not a failure, and this picks it out. All of:
      1. not trusted (confidence under 0.5);
      2. good measuring conditions: the confidence "quality" (pixels, facing,
         movement, clipping, colour disturbance) at least 0.9;
      3. not swinging clearly out of step: a region that swings 4 x its
         noise or more, but a third of a beat off, is more likely shine or
         movement than blood, and stays "not trusted". (Below 4 x the phase
         is mostly noise and says nothing either way.)
      4. quiet enough to tell: what it measured, plus 3 of its own noise
         widths, is still below the typical strength of this face. So a
         typical pulse would have stood far above this region's noise, and
         it did not show. A noisy region can never pass: its 3 noise widths
         alone exceed the typical strength.
    "Typical" is the middle value (median) of the trusted regions' strengths,
    and only exists when at least a third of the face is trusted: the median
    of a few lucky regions is not typical of anything.

    Why 3 noise widths and not 2: some 30 regions are tested in every map,
    every second. At 2, a region that really pulses like the rest would pass
    by chance about once per map; at 3, about once in 25 maps.

    Checked on a recording made after an ice pack on one cheek (eight maps): 2
    to 6 of the 26-37 untrusted regions pass; the others are too noisy to say
    and stay "not trusted". A stricter claim, "no pulse here" (under half the
    typical strength for sure), passed none.

    amp: the measured in-step amplitude (noise still in it); amp_err: its
    noise width; strength: amp with the expected noise taken off (what the map
    reports); z = amp / amp_err; phase_rad: behind the reference's clock.
    """
    n = len(amp)
    trusted = scores.confidence >= SHOW_THRESHOLD
    usable = trusted & np.isfinite(strength) & (strength > 0)
    if usable.sum() < max(3, WEAK_MIN_SHARE * n):
        return np.zeros(n, dtype=bool)
    typical = float(np.median(strength[usable]))
    in_step = (z < WEAK_CLEAR_Z) | (np.degrees(np.abs(phase_rad)) <= STEP_DEG[0])
    with np.errstate(invalid="ignore"):
        quiet = (amp_err > 0) & (amp + WEAK_Z * amp_err < typical)
    return ~trusted & (scores.quality >= WEAK_MIN_QUALITY) & in_step & quiet


def narrow_band(f0_hz: float, fs: float) -> np.ndarray:
    """Band-pass around the heart rate (second-order Butterworth, run forwards and back).

    Keeps the heartbeat's main wave and the noise right next to it; leaves
    out its second wave at twice the rate (so the clock hand is clean) and
    most other noise.
    """
    half = min(NARROW_HALF_WIDTH_HZ, 0.45 * f0_hz)
    return butter(2, [f0_hz - half, f0_hz + half], btype="bandpass", fs=fs, output="sos")


def _filter_response(sos: np.ndarray, f0_hz: float, fs: float) -> tuple[float, float]:
    """(gain at f0, fraction of white noise's power the filter lets through), for forwards-and-back filtering.

    Used to turn the leftover noise after filtering back into the noise the
    lock-in actually sees at the heart rate.
    """
    freqs, h = sosfreqz(sos, worN=4096, fs=fs)
    gain = np.abs(h) ** 2  # run twice (forwards and back): the amplitude response is squared
    return float(np.interp(f0_hz, freqs, gain)), float(np.mean(gain**2))


def pulse_weights(pulse_colour: np.ndarray, noise_cov: np.ndarray) -> np.ndarray:
    """Colour weights w (3,): w . pulse_colour = 1, w . (1, 1, 1) = 0, least noise.

    "Least noise" with these two rules is a small textbook problem (minimise
    w' C w under two linear conditions, solved with Lagrange multipliers):
    w = C^-1 A' (A C^-1 A')^-1 (1, 0), with A's rows the two directions.
    """
    a = np.stack([pulse_colour, np.ones(3)])
    c = noise_cov + np.eye(3) * max(np.trace(noise_cov) / 3, 1e-30) * 1e-6  # tiny ridge: never singular
    c_inv_at = np.linalg.solve(c, a.T)
    return c_inv_at @ np.linalg.solve(a @ c_inv_at, np.array([1.0, 0.0]))


def _pulse_colour(pooled_nb: np.ndarray, ref_nb: np.ndarray, mask: np.ndarray) -> tuple[np.ndarray, float]:
    """How each colour channel of the pooled face moves with the reference.

    Returns (colour (3,) scaled so its mean is -1: "more blood = 1% darker on
    average", sign) where sign (+1 or -1) says whether the reference had to
    be flipped so that its peaks mean MORE blood.

    The comparison is tapered (a Hann window: full weight in the middle of
    the window, fading to zero at its ends). Why: the pooled colour can hold
    brightness changes far bigger than the pulse (a head bob 10x the pulse,
    at another rate). Over a window with hard ends, a bit of any other
    rhythm always "matches" the reference by chance, and that bit lands in
    the brightness part of this colour: exactly the part that sets the "% of
    brightness" scale of every strength (a 5% bob made all strengths 24%
    too small in a test). Fading the ends makes that chance match about a
    thousand times smaller for rhythms a few BPM or more away from the
    heart rate.
    """
    taper = np.zeros(len(ref_nb))
    idx = np.flatnonzero(mask)
    if len(idx) > 2:
        taper[idx[0]:idx[-1] + 1] = np.hanning(idx[-1] - idx[0] + 1)
    taper *= mask
    r = ref_nb * taper
    colour = pooled_nb.T @ r / max(float(r @ ref_nb), 1e-30)
    sign = -1.0 if colour.mean() > 0 else 1.0  # blood darkens skin: the pulse colour's mean is negative
    colour = colour * sign
    mean = -colour.mean()
    if not (mean > 0.2 * np.sqrt(np.mean(colour**2))):
        return FALLBACK_PULSE_COLOUR.copy(), sign  # no usable brightness part: use the textbook colour
    return colour / mean, sign


def _noise_covariance(x: np.ndarray, valid: np.ndarray, pixels: np.ndarray) -> np.ndarray:
    """Typical sensor noise between R, G and B (3, 3), for a region of one pixel.

    Frame-to-frame differences are almost pure noise (the pulse and the
    lighting change much more slowly than 1/30 s). Noise shrinks as
    1/pixels, so each region's noise is scaled up by its pixel count and the
    regions are averaged.
    """
    pair = valid[1:] & valid[:-1]
    d = np.diff(x, axis=0)[pair]  # (pairs, R, 3)
    if len(d) < 3:
        return np.eye(3)
    cov = np.einsum("tri,trj->rij", d, d) / (2.0 * len(d))  # a difference has twice the noise
    return (cov * pixels[:, None, None]).mean(axis=0)


def _average_beats(ref_bb: np.ndarray, signals: np.ndarray, measure: np.ndarray, period: float) -> np.ndarray | None:
    """Average heartbeat of every signal (BEAT_SAMPLES, R), cut at the reference's peaks.

    Each beat runs from one reference peak to the next. Beats are slightly
    different lengths (the heart rate wobbles), so each is stretched to
    BEAT_SAMPLES points: point 0 is the reference peak, point k is k/32 of
    the way to the next one. Then all beats are averaged point by point.
    Peak times are refined between samples (a parabola through the top three
    samples), because 1/30 s steps are coarse next to the delays we look for.
    """
    peaks, _ = find_peaks(ref_bb, distance=max(1, int(0.6 * period)), height=0.0)
    peaks = peaks[(peaks > 0) & (peaks < len(ref_bb) - 1)]
    if len(peaks) < 2:
        return None
    y0, y1, y2 = ref_bb[peaks - 1], ref_bb[peaks], ref_bb[peaks + 1]
    curve = y0 - 2 * y1 + y2
    shift = np.where(curve < 0, 0.5 * (y0 - y2) / np.where(curve < 0, curve, -1.0), 0.0)
    at = peaks + np.clip(shift, -0.5, 0.5)
    start, end = at[:-1], at[1:]
    length = end - start
    bad = np.concatenate([[0], np.cumsum(~measure)])  # count of unusable samples before each index
    first, last = np.floor(start).astype(int), np.ceil(end).astype(int)
    keep = (length > 0.7 * period) & (length < 1.4 * period) & (bad[last + 1] - bad[first] == 0)
    if keep.sum() < MIN_BEATS:
        return None
    pos_ = start[keep, None] + length[keep, None] * np.arange(BEAT_SAMPLES)[None, :] / BEAT_SAMPLES
    i0 = np.floor(pos_).astype(int)
    frac = (pos_ - i0)[..., None]
    beats = signals[i0] * (1 - frac) + signals[np.minimum(i0 + 1, len(signals) - 1)] * frac  # (B, 32, R)
    return beats.mean(axis=0)


def compute_map(
    t_ms,
    rgb,
    count,
    usable,
    regions,
    *,
    fs: float = 30.0,
    clipped=None,
    facing=None,
    motion=None,
    window_s: float = MAP_WINDOW_S,
) -> dict:
    """Pulse map for the newest `window_s` seconds (see the module docstring).

    t_ms (N,) frame times; rgb (N, R, 3) region colours; count (N, R) pixels;
    usable (N,) face found and every region measured; regions: load_regions().
    Optional: clipped (N, R) clipped-pixel fraction, facing (N, R) cos to the
    camera (confidence.region_facing), motion (N,) px per frame
    (confidence.face_motion; NaN = unknown).
    Returns a JSON-safe dict (docs/phase2-contracts.md section 3).
    """
    n_reg = len(regions)
    t_ms = np.asarray(t_ms, dtype=np.float64)
    rgb = np.asarray(rgb, dtype=np.float64)
    count = np.asarray(count, dtype=np.float64)
    n = len(t_ms)
    if n_reg == 0 or rgb.shape != (n, n_reg, 3) or count.shape != (n, n_reg) or len(usable) != n:
        raise ValueError(f"expected {n_reg} regions: t_ms (N,), rgb (N, R, 3), count (N, R), usable (N,); "
                         f"got {t_ms.shape}, {rgb.shape}, {count.shape}, {np.shape(usable)}")

    # Bad frames are refused at the door (as in pipeline.py): a frame counts
    # only if every region has a real, positive colour and some pixels.
    ok = np.asarray(usable, dtype=bool) & np.isfinite(t_ms)
    if n:
        ok &= np.isfinite(rgb).all(axis=(1, 2)) & (rgb > 0).all(axis=(1, 2)) & (count > 0).all(axis=1)
    rows = np.flatnonzero(ok)
    if len(rows):
        rows = rows[t_ms[rows] >= t_ms[rows].max() - window_s * 1000.0]
    pixels = np.median(count[rows], axis=0) if len(rows) else np.zeros(n_reg)
    if len(rows) < 2 or np.ptp(t_ms[rows]) <= 0:
        return _result("warming_up", 0.0, window_s, regions, pixels)

    t_s, grid, valid = resample_uniform(t_ms[rows], rgb[rows], fs)  # (M, R, 3)
    seconds = valid.sum() / fs  # usable seconds (gaps don't count)
    if seconds < MAP_NEEDED_S:
        return _result("warming_up", seconds, window_s, regions, pixels)

    m_len = len(t_s)
    edge = int(round(EDGE_S * fs))
    measure = valid.copy()
    measure[:edge] = False
    measure[m_len - edge:] = False

    clip_mean = _window_mean(clipped, rows)
    facing_mean = _window_mean(facing, rows)
    motion_mean = _window_mean(motion, rows)
    motion_mean = float(motion_mean) if motion_mean is not None else None

    # 2. Reference heartbeat from the calm part of the face. Fixed weights =
    # each region's typical pixel count (pool.py explains why fixed), 0 for
    # disturbed regions.
    swing = colour_swing(grid, valid, pixels, fs)
    calm = swing <= CALM_SWING
    if calm.sum() < MIN_CALM_REGIONS:
        calm = np.ones(n_reg, dtype=bool)
    weights = count[rows].mean(axis=0) * calm
    pooled = pool_face(grid, np.broadcast_to(weights, grid.shape[:2]))  # (M, 3), about 1.0
    pos_out = pos(pooled, fs)
    ref_bb = bandpass(pos_out, fs)
    bpm, snr = peak_and_snr(ref_bb[edge:m_len - edge], fs, window_s=PEAK_WIDTH_S)
    rms = float(np.sqrt(np.mean(ref_bb[measure] ** 2))) if measure.any() else 0.0
    heartbeat = bool(np.isfinite(snr) and snr >= MIN_REFERENCE_SNR_DB and rms >= MIN_PULSE_RMS)
    if not heartbeat:
        scores = score_regions(None, None, pixels, facing=facing_mean, motion=motion_mean, clipped=clip_mean,
                               swing=swing, heartbeat=False)
        return _result("ok", seconds, window_s, regions, pixels, scores=scores,
                       snr_db=snr if np.isfinite(snr) else None, reference_regions=int(calm.sum()))

    f0 = bpm / 60.0
    sos = narrow_band(f0, fs)
    ref_nb = sosfiltfilt(sos, pos_out)
    pooled_nb = sosfiltfilt(sos, pooled - 1.0, axis=0)

    # 3. Pulse colour and the region signals ("how much darker than usual").
    colour, sign = _pulse_colour(pooled_nb, ref_nb, measure)
    ref_bb, ref_nb = ref_bb * sign, ref_nb * sign  # peaks now mean more blood
    x = grid / grid.mean(axis=0, keepdims=True) - 1.0  # each region relative to its own average colour
    w = pulse_weights(colour, _noise_covariance(x, valid, pixels))
    s = x @ w  # (M, R): pulse signal per region, 0.01 = 1% darker
    s_nb = sosfiltfilt(sos, s, axis=0)
    s_bb = bandpass(s, fs)

    # 4. Lock-in against the reference's clock hand.
    phase = np.angle(hilbert(ref_nb))
    cos_p, sin_p = np.cos(phase[measure]), np.sin(phase[measure])
    design = np.column_stack([cos_p, sin_p])  # (n, 2)
    gram = design.T @ design
    y = s_nb[measure]  # (n, R)
    coef = np.linalg.solve(gram, design.T @ y)  # (2, R): a and b for every region at once
    resid = y - design @ coef
    dof = max(len(y) - 2, 1)
    noise_var = (resid**2).sum(axis=0) / dof  # leftover noise after filtering
    gain, passed = _filter_response(sos, f0, fs)
    white_var = noise_var / passed  # the same noise before the filter (per sample)
    cov_scale = np.diag(np.linalg.inv(gram))  # how noise turns into uncertainty of a and b
    a, b = coef / gain  # undo the filter's (small) loss at the heart rate
    var_a, var_b = white_var * cov_scale[0], white_var * cov_scale[1]
    amp = np.hypot(a, b)
    amp_err = np.sqrt((var_a + var_b) / 2)
    with np.errstate(divide="ignore", invalid="ignore"):
        z = np.where(amp_err > 0, amp / amp_err, 0.0)
    # A noisy amplitude is biased upwards (noise adds to it in any
    # direction); taking off the expected noise power removes that bias, so
    # a region with no pulse comes out near 0, not at its noise level.
    strength = np.sqrt(np.maximum(amp**2 - var_a - var_b, 0.0))
    delta = np.arctan2(b, a)  # radians behind the reference's clock
    unwrapped = np.unwrap(phase[measure])
    span = (np.flatnonzero(measure)[-1] - np.flatnonzero(measure)[0]) / fs
    omega = (unwrapped[-1] - unwrapped[0]) / span if span > 0 else 2 * np.pi * f0
    if not (0.8 < omega / (2 * np.pi * f0) < 1.25):
        omega = 2 * np.pi * f0  # the clock hand stalled or raced (gaps): trust the spectrum instead
    total = (y**2).sum(axis=0)
    with np.errstate(divide="ignore", invalid="ignore"):
        correlation = np.sqrt(np.clip(1.0 - (resid**2).sum(axis=0) / np.where(total > 0, total, 1.0), 0.0, 1.0))
    correlation = np.where(total > 0, correlation, 0.0)

    # 6. Confidence (before beats: only confident regions get one).
    scores = score_regions(z, delta, pixels, facing=facing_mean, motion=motion_mean, clipped=clip_mean,
                           swing=swing)
    # 7. Measured well, and pulsing less than the rest of this face.
    weak = weaker_than_the_rest(amp, amp_err, strength, z, delta, scores)

    # 5. Average heartbeat, % of brightness, positive = more blood.
    beats = _average_beats(ref_bb, s_bb, measure, fs * 2 * np.pi / omega)

    per_region = []
    for k in range(n_reg):
        has_delay = z[k] >= DELAY_MIN_Z
        shown = scores.confidence[k] >= SHOW_THRESHOLD
        per_region.append({
            "strength": _num(100 * strength[k], 4),
            "strength_err": _num(100 * amp_err[k], 4),
            "delay_ms": _num(1000 * delta[k] / omega, 1) if has_delay else None,
            "delay_err_ms": _num(1000 * amp_err[k] / amp[k] / omega, 1) if has_delay else None,
            "correlation": _num(correlation[k], 3),
            "beat": [round(float(v), 4) for v in 100 * beats[:, k]] if beats is not None and shown else None,
        })
    symmetry = compare_sides(regions, 100 * strength, 100 * amp_err, scores.confidence, scores.quality)
    return _result("ok", seconds, window_s, regions, pixels, scores=scores, per_region=per_region,
                   bpm=bpm, snr_db=snr, symmetry=symmetry, reference_regions=int(calm.sum()), weak=weak)
