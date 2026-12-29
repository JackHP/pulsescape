"""Is this heart rate believable? A check on a rate that the pulse maths proposes.

The pulse maths (signal/) always finds SOME strongest rhythm in the face's
colour, and its signal-to-noise figure only says how much that rhythm stands
out. A hand-held camera's shake stands out too: on a real recording the
shake's rhythm (70 a minute) was reported with full confidence. This module
does not look for a rate. It takes the proposed rate and asks questions a
real pulse can answer and a shake or a flicker mostly cannot, using the last
10 seconds of the face's skin regions:

  colour     Does the rhythm have blood's colours? Blood changes green most,
             blue less, red least, all in step. A change in light or shading
             changes all three about equally.
  halves     Do the left and right halves, and the upper and lower halves,
             of the face each show the rhythm, in step with the whole face?
             A pulse is everywhere at once; a shadow sliding over one cheek
             is not.
  regions    Do most single regions show it, in step?
  motion     Is it NOT the rhythm of the face's own movement in the picture
             (position, size, tilt of the line between the eyes), and is the
             picture reasonably still?
  stability  Is it there in the first 5 seconds and in the last 5 seconds?
  coverage   Was enough of the 10 seconds actually measured?
  harmonic   Is there also a rhythm at twice the rate? A heartbeat is not a
             pure wave, so it has one. Only ever a small bonus: a faint pulse
             has no visible harmonic.

Each answer is a score from 0 (no) to 1 (yes); together they give one
confidence, 0..1. From 0.5 the rate is "believed".

Where the numbers come from: on hand-held clips with a pulse of known rate
added, this check cut "sure and wrong" answers from about 20% to under 1%;
on still clips it stays sure. The limits below were set on a handful of
clips and are first values, not laws.

A word used below: a SPECTRUM says how strong each rhythm is in a signal
(how much there is at 60 a minute, at 61, ...). Each of its numbers is
"complex": it has a size (how strong) and an angle (when in the beat the
rhythm peaks). Two signals are "in step" at a rate when their angles agree.

Estimates from an experimental setup; nothing here is a medical measurement.
"""

from __future__ import annotations

import numpy as np

WINDOW_S = 10.0  # the stretch of time looked at
SAMPLE_FPS = 30.0  # the camera's frame rate, for counting how much was measured
RATE_STEP_HZ = 0.05  # spacing of the rhythms looked at (3 a minute)
MIN_BPM, MAX_BPM = 42.0, 180.0  # rates the check covers
BAND_HZ = (0.7, 3.0)  # 42 to 180 a minute: where a rival rhythm is looked for
PEAK_SUPPORT = 0.65  # full marks when the rate is at least ~0.88 as strong as the strongest rhythm
COLOUR_TOLERANCE = 0.5
MOTION_STEP = 0.003  # movement per frame (as a share of the eyes' distance) that starts to count
MOTION_PENALTY = 0.7
REGION_SHARE = 0.5
FRAME_SHARE = 0.65  # share of the 10 s that must be measured for full marks
HARMONIC_BONUS = 0.10
HARMONIC_FLOOR = 0.03
AGREEMENT_EXPONENT = 0.4
BELIEVED_FROM = 0.5
MIN_FRAMES = 2 * SAMPLE_FPS  # fewer measured frames than this in the window: nothing can be checked

# The four eye corners in the face mesh: they move less with expression than the mouth does.
EYE_POINTS = (33, 133, 362, 263)

# The checks that can each lower the confidence, with what to tell the person when one fails.
REASONS = {
    "colour": "its colours are not blood's, more like a change in light or shading",
    "halves": "the parts of the face don't agree on it",
    "regions": "too few areas of the face show it",
    "motion": "it matches how the face moves in the picture",
    "stability": "it comes and goes within 10 seconds",
    "coverage": "too little of the face was measured",
}
TOO_LITTLE = "too little of the face was measured in the last 10 seconds"
OUT_OF_RANGE = f"the check covers {MIN_BPM:.0f} to {MAX_BPM:.0f} a minute"


def _ramp(value, low, high):
    """0 at `low`, 1 at `high`, a straight line between."""
    return np.clip((value - low) / (high - low), 0, 1)


def _spectrum(t, values, hz, start, end):
    """How strong each rhythm in `hz` is in each column of `values`, between `start` and `end`.

    t: (N,) times in seconds, as the camera took the frames (uneven, with
    gaps). values: (N, C), NaN where a column was not measured. Works on the
    real times, so nothing has to be invented to fill gaps. Returns (len(hz), C)
    complex numbers; a column measured too rarely gives 0.
    """
    # Fade the window in and out (a "Hann taper"): a stretch cut off sharply
    # at its ends looks as if it contained rhythms that aren't there.
    x = (t - (start + end) / 2) / (end - start)
    taper = np.cos(np.pi * x) ** 2
    valid = np.isfinite(values)
    weights = taper[:, None] * valid
    total = weights.sum(axis=0)
    denominator = np.maximum(total, 1e-12)
    clean = np.where(valid, values, 0)
    # Take out each column's level and its slope over the window, so slow
    # changes in light or pose don't leak into the rhythms.
    time_mean = (x @ weights) / denominator
    time_delta = x[:, None] - time_mean
    level = (taper @ clean) / denominator
    clean = np.where(valid, clean - level, 0)
    slope = (taper @ (time_delta * clean)) / np.maximum((weights * time_delta**2).sum(axis=0), 1e-12)
    residual = taper[:, None] * np.where(valid, clean - time_delta * slope, 0)
    # Compare the signal with a wave of each rate (a Fourier sum on the real times).
    phase = -2j * np.pi * (t[:, None] - end) * hz
    spectrum = (np.exp(phase).T @ residual) * (2 / denominator)
    # With this taper a fully measured column has half its plain weight.
    # Columns with less than a fifth of that are dropped.
    spectrum[:, total < SAMPLE_FPS * (end - start) / 10] = 0
    return spectrum


def _support(candidate, strongest):
    """How well a rhythm holds up against the strongest one around: 0..1."""
    ratio = candidate / np.maximum(strongest, 1e-12)
    return _ramp(ratio, PEAK_SUPPORT / 2, min(1.0, 1.35 * PEAK_SUPPORT))


def _pulse(rgb_spectrum):
    """Green minus the middle of red and blue.

    The same relative change in all three colours (brightness) cancels;
    green changing more than the others, as blood makes it, survives.
    """
    return rgb_spectrum[..., 1] - (rgb_spectrum[..., 0] + rgb_spectrum[..., 2]) / 2


def _colour_score(rgb):
    """rgb: the whole face's red, green, blue at the proposed rate (complex). 0..1: blood-like?"""
    red, green, blue = rgb
    if abs(green) < 1e-12:
        return 0.0
    # Measure red and blue against green. A small positive number = a weaker
    # swing in step with green (blood). Near 1 = as strong as green
    # (brightness). An "imaginary" part = out of step with green.
    red, blue = red / green, blue / green
    bright = max(red.real, blue.real)
    contrast = _ramp(1 - bright, 0, COLOUR_TOLERANCE)
    order = _ramp(blue.real - red.real, -COLOUR_TOLERANCE / 2, COLOUR_TOLERANCE / 4)
    in_step = 1 - _ramp(max(abs(red.imag), abs(blue.imag), -red.real, -blue.real),
                        COLOUR_TOLERANCE / 3, COLOUR_TOLERANCE)
    direct = (contrast * order * in_step) ** (1 / 3)

    # Shading can add the same swing to all three colours on top of a real
    # pulse and hide blood's signature. So also test what is left after
    # taking red's swing out of the others: blue's should then lie between
    # red's and green's, in step. A tiny leftover gets little credit.
    green_red = 1 - red
    channel_span = abs(green_red) / max(1, abs(red), abs(blue))
    blue_red = (blue - red) / green_red if abs(green_red) > 1e-12 else 0
    departure = abs(blue_red - np.clip(blue_red.real, 0, 1))
    chromatic = _ramp(channel_span, COLOUR_TOLERANCE / 4, COLOUR_TOLERANCE)
    shape = 1 - _ramp(departure, COLOUR_TOLERANCE / 4, COLOUR_TOLERANCE)
    return float(max(direct, 0.8 * chromatic * shape))


def movement_tracks(eyes, face, aspect):
    """The face's movement in the picture, from the four eye corners.

    eyes: (N, 4, 2) the EYE_POINTS as fractions of the picture (x, y); face:
    (N,) was a face found; aspect: picture height / width. Returns (N, 4):
    position x and y (in eye-distances), log of the size, and the tilt of the
    line between the eyes (radians); NaN rows without a face.
    (The phone's gyroscope would be a fifth kind of track; not used yet.)
    """
    points = np.array(eyes, np.float64)
    points[:, :, 1] *= aspect  # the same units across and down
    left = points[:, :2].mean(axis=1)
    right = points[:, 2:].mean(axis=1)
    axis = right - left
    mid = (left + right) / 2
    width = np.linalg.norm(axis, axis=1)
    valid = np.asarray(face, bool) & np.isfinite(points).all(axis=(1, 2)) & (width > 0)
    tracks = np.full((len(points), 4), np.nan)
    if valid.any():
        tracks[valid, :2] = mid[valid] / np.median(width[valid])
        tracks[valid, 2] = np.log(width[valid])
        tracks[valid, 3] = np.unwrap(np.arctan2(axis[valid, 1], axis[valid, 0]))
    return tracks


def _motion_score(t, tracks, hz, candidate, band, start, end):
    """1 = the rate is not a rhythm of the face's movement and the picture is still; lower otherwise."""
    # Does a movement track have an unusually strong rhythm right at this rate?
    power = abs(_spectrum(t, tracks, hz, start, end))
    near = abs(hz - hz[candidate]) <= 1 / (end - start)
    at_rate = power[near].max(axis=0)
    rhythmic = _support(at_rate, power[band].max(axis=0))
    above_floor = _ramp(at_rate / np.maximum(np.median(power[band], axis=0), 1e-12), 2, 5)
    # ...but a track that barely moves doesn't count, however "rhythmic".
    amplitude = _ramp(at_rate * (2 * np.pi * hz[candidate] / SAMPLE_FPS), MOTION_STEP / 4, MOTION_STEP)
    coincident = np.max(rhythmic * above_floor * amplitude)

    # And how much does the picture move from one frame to the next, at all?
    dt = np.diff(t)
    steps = np.diff(tracks[:, :4], axis=0)
    adjacent = np.isfinite(steps).all(axis=1) & (dt > 0) & (dt < 3 / SAMPLE_FPS)
    if not adjacent.any():
        return 0.5
    steps[:, 2:] *= 0.5  # size and tilt changes, as movement half an eye-distance from the middle
    speed = np.linalg.norm(steps[adjacent], axis=1) / (SAMPLE_FPS * dt[adjacent])
    movement = _ramp(np.median(speed), MOTION_STEP, 5 * MOTION_STEP)
    return float((1 - MOTION_PENALTY * coincident) * (1 - 0.5 * movement))


def _coverage(t, measured, start, end):
    """Frames measured, and the share of the window's 1/30 s slots that hold one.

    Counting slots, not frames: a burst of frames can't make up for a gap elsewhere.
    """
    slots = np.rint((t[measured] - start) * SAMPLE_FPS).astype(int)
    fraction = min(1.0, len(np.unique(slots)) / ((end - start) * SAMPLE_FPS))
    return len(slots), fraction


def evidence(t_s, rgb, count, face, eyes, bpm, *, side, centre_y, aspect, end=None):
    """The scores for a proposed rate, or None when there is too little to judge.

    t_s      (N,) frame times in seconds (the phone's clock; uneven is fine)
    rgb      (N, R, 3) mean colour of each skin region; NaN where not measured
    count    (N, R) pixels averaged per region (0 = not measured)
    face     (N,) was a face found in the frame
    eyes     (N, 4, 2) the EYE_POINTS of the face mesh, fractions of the picture
    bpm      the proposed heart rate
    side     (R,) "left" / "right" per region; centre_y (R,) its height on a
             standard face; aspect = picture height / width
    end      the window is the WINDOW_S seconds up to here (default: the last frame)

    Returns a dict: the seven scores (0..1) and, for inspection,
    measured_frames, measured_fraction and supporting_regions.
    """
    t_s = np.asarray(t_s, np.float64)
    if not len(t_s) or bpm is None or not np.isfinite(bpm) or not MIN_BPM <= bpm <= MAX_BPM:
        return None
    end = t_s[-1] if end is None else end
    start = end - WINDOW_S
    take = (t_s > start) & (t_s <= end)
    t = t_s[take]
    rgb = np.asarray(rgb, np.float64)[take]
    face = np.asarray(face, bool)[take]
    valid = face[:, None] & (np.asarray(count)[take] > 0) & np.isfinite(rgb).all(axis=2)
    measured_frames, measured_fraction = _coverage(t, valid.any(axis=1), start, end)
    if measured_frames < MIN_FRAMES:
        return None

    # Each region as a change relative to its own usual colour (0.01 = 1%
    # brighter than usual): comparable across skin tones and regions, and a
    # region dropping out for some frames can't shift an average.
    colours = np.where(valid[:, :, None], rgb, np.nan)
    means = np.nansum(colours, axis=0) / np.maximum(valid.sum(axis=0)[:, None], 1)
    relative = colours / np.where(means > 0, means, np.nan) - 1

    # The rhythms to look at: every 3 a minute, plus exactly the proposed rate and its double.
    hz = np.arange(0.5, 6.25 + RATE_STEP_HZ / 2, RATE_STEP_HZ)
    hz = np.unique(np.round(np.r_[hz, bpm / 60, 2 * bpm / 60, BAND_HZ[0], BAND_HZ[1]], 8))
    candidate = np.argmin(abs(hz - bpm / 60))
    band = (hz >= BAND_HZ[0]) & (hz <= BAND_HZ[1])

    n_regions = relative.shape[1]
    spectrum = _spectrum(t, relative.reshape(len(t), -1), hz, start, end).reshape(len(hz), n_regions, 3)
    pulse = _pulse(spectrum)  # (rhythm, region)
    whole = pulse.mean(axis=1)  # the whole face

    # halves: left, right, upper, lower. Each must show the rate nearly as
    # strongly as its own strongest rhythm, and in step with the whole face.
    side = np.asarray(side)
    centre_y = np.asarray(centre_y, np.float64)
    upper = centre_y >= np.median(centre_y)
    group_scores = []
    for group in (side == "left", side == "right", upper, ~upper):
        if not group.any():
            group_scores.append(0.0)
            continue
        component = pulse[:, group].mean(axis=1)
        strong = _support(abs(component[candidate]), abs(component[band]).max())
        alignment = (component[candidate] * whole[candidate].conjugate()).real
        in_step = _ramp(alignment / max(abs(component[candidate] * whole[candidate]), 1e-20), 0, 1)
        group_scores.append(strong * in_step)

    # regions: the same question of every single region.
    region = _support(abs(pulse[candidate]), abs(pulse[band]).max(axis=0))
    alignment = (pulse[candidate] * whole[candidate].conjugate()).real
    region = region * _ramp(alignment / np.maximum(abs(pulse[candidate] * whole[candidate]), 1e-20), 0, 1)

    # stability: the first and the second 5 seconds, each on its own. Five
    # seconds can't place a rate precisely, so this is a soft vote.
    local = []
    for a, b in ((start, (start + end) / 2), ((start + end) / 2, end)):
        part = (t > a) & (t <= b)
        segment = relative[part]
        local_spectrum = _spectrum(t[part], segment.reshape(len(segment), n_regions * 3), hz[band], a, b)
        power = abs(_pulse(local_spectrum.reshape(band.sum(), -1, 3)).mean(axis=1))
        local.append(_support(power[np.argmin(abs(hz[band] - bpm / 60))], power.max()))

    # harmonic: something at twice the rate, standing above its surroundings
    # (and above what merely leaks over from the strong main rhythm).
    distance = abs(hz - 2 * bpm / 60)
    harmonic_peak = abs(whole[distance <= 1 / WINDOW_S]).max()
    background = np.median(abs(whole[(distance > 2 / WINDOW_S) & (distance <= 0.5)]))
    harmonic_floor = max(background, HARMONIC_FLOOR * abs(whole[candidate]), 1e-12)

    tracks = movement_tracks(np.asarray(eyes, np.float64)[take], face, aspect)
    return {
        "halves": float(np.mean(group_scores)),
        "colour": _colour_score(spectrum[candidate].mean(axis=0)),
        "motion": _motion_score(t, tracks, hz, candidate, band, start, end),
        "stability": float(np.sqrt(local[0] * local[1])),
        "harmonic": float(_ramp(harmonic_peak / harmonic_floor, 1, 4)),
        "coverage": float(_ramp(measured_fraction, FRAME_SHARE / 2, FRAME_SHARE)),
        "regions": float(_ramp(region.mean(), REGION_SHARE / 2, REGION_SHARE)),
        "measured_frames": int(measured_frames),
        "measured_fraction": float(measured_fraction),
        "supporting_regions": int(np.count_nonzero(region >= 0.5)),
    }


def _factors(scores) -> dict:
    """What each check contributes to the confidence (1 = no objection)."""
    factors = {key: float(scores[key]) for key in ("halves", "colour", "motion", "coverage", "regions")}
    # Five seconds can simply be too short for a clear peak in both halves of
    # the window: disagreement there lowers the confidence, it never vetoes.
    factors["stability"] = 0.5 + 0.5 * float(scores["stability"])
    return factors


def confidence(scores) -> float:
    """One number 0..1 from the scores (None, i.e. nothing to judge, gives 0).

    The checks are multiplied, so one serious objection is enough to sink
    the result; the power softens that (five checks at 0.8 would otherwise
    multiply down to 0.33). A harmonic adds a little, never much.
    """
    if scores is None:
        return 0.0
    agreement = float(np.prod(list(_factors(scores).values())) ** AGREEMENT_EXPONENT)
    harmonic = HARMONIC_BONUS * scores["harmonic"]
    return float(agreement + harmonic * agreement * (1 - agreement))


def verdict(scores, bpm=None) -> dict:
    """Confidence, yes/no, and the main objection in plain words (None when believed).

    Ready to send to a page: plain numbers and text only.
    """
    if scores is None:
        outside = bpm is not None and np.isfinite(bpm) and not MIN_BPM <= bpm <= MAX_BPM
        return {"confidence": 0.0, "believed": False, "weakest": None,
                "reason": OUT_OF_RANGE if outside else TOO_LITTLE, "checks": None}
    value = confidence(scores)
    factors = _factors(scores)
    weakest = min(factors, key=factors.get)
    believed = value >= BELIEVED_FROM
    return {
        "confidence": round(value, 2),
        "believed": bool(believed),
        "weakest": weakest,
        "reason": None if believed else REASONS[weakest],
        "checks": {key: round(float(scores[key]), 2)
                   for key in ("colour", "halves", "regions", "motion", "stability", "coverage", "harmonic")},
    }
