"""Follow the heart rate through time instead of trusting each window's tallest peak.

The idea in one paragraph
-------------------------
The window pipeline looks at the last 10 s, finds the tallest peak of the
spectrum and calls that the heart rate. When the pulse is weak, the tallest
peak is often noise, and it jumps around from one window to the next. A
heart rate, on the other hand, changes slowly. So instead of deciding each
window on its own, we keep a running belief: "how likely is each rate from
42 to 180 a minute, right now?" Each new window's spectrum nudges that
belief towards the rates it shows; between windows the belief is allowed to
drift a little (a heart speeds up or slows down gradually) and, rarely, to
jump. This is a hidden Markov model (HMM): the "hidden" thing is the true
rate, the "observations" are the spectra. Live, it runs forward in time
only (it can't see the future).

The confidence is how much of that belief sits close to the answer, times
how much of the last window was actually measured, times a discount when
the face swayed in the picture at that same rate (the tracker cannot tell a
steady sway rhythm from a pulse; see sway_discount).

Following the cleaned trace (signal/clean.py) like this was the best of nine
methods tried: about twice as many right answers on hand-held clips as the
tallest peak of each window, and still wrong more often than right there.
Every parameter is in P below, with the reason for its value.

Estimates from an experimental setup; nothing here is a medical measurement.
"""

from __future__ import annotations

import numpy as np

from .filters import bandpass

FS = 30.0  # samples per second of the even grid everything is put on
BPMS = np.arange(42.0, 180.01, 0.5)  # the rates considered

P = dict(
    # A window of 10 s, as the window pipeline: it can just tell apart rates 6 a minute apart.
    window_s=10.0,
    # A new column of the map every 0.5 s. Only costs time; 0.25 or 1 s gave the same results.
    step_s=0.5,
    # A frame is usable if at least half of the regions were measured. In hand-held clips most
    # frames have a few regions missing; requiring all of them threw away the stretch where the
    # pulse was.
    min_fraction=0.5,
    # Evidence for rate f also counts half the power at 2f: a pulse wave is not a pure sine, its
    # 2nd harmonic is real evidence for f (and this keeps 2f from winning on its own).
    harmonic=0.5,
    # How strongly one window's spectrum pulls the belief. 1 = what the maths says for a sine in
    # white noise (see _loglik); larger values made the confidence over-sure on hand-held clips.
    beta=1.0,
    # How far the rate may wander: a random walk of 1.5 a minute per sqrt(second) (about 5 in 10 s).
    walk_bpm=1.5,
    # Chance per second that the rate jumps anywhere: lets the tracker let go of a wrong rate.
    jump=0.01,
    # Keep saying the last rate for at most 10 s after the face was lost (with falling
    # confidence); after that, "can't say". (The live display is stricter: livebelief.py.)
    max_coast_s=10.0,
    # Don't be sure of a rate at which the face sways in the picture: confidence x 1 / (1 +
    # (sway / 2%)^2), sway = how far the face moves back and forth at that rate, in % of the
    # face's width. In still clips the true pulse came with up to 1.4% sway (the head bobs a
    # little with each beat); the strong false rhythms of hand-held clips came with 4-30%.
    sway_ref=2.0,
)


# --------------------------------------------------------------------------- input signals

def face_movement(landmarks: np.ndarray) -> np.ndarray:
    """Four numbers that say where one frame's face is in the picture: the middle (x, y, as
    fractions of the picture), the width (fraction of the picture's width) and the tilt of the
    line between the outer eye corners (radians). landmarks: (L, 3) face mesh."""
    lm = np.asarray(landmarks, np.float64)
    x, y = lm[:, 0], lm[:, 1]
    return np.array([x.mean(), y.mean(), x.max() - x.min(), np.arctan2(y[263] - y[33], x[263] - x[33])])


def trace_on_grid(t: np.ndarray, trace: np.ndarray, weight: np.ndarray, high_hz: float = 6.5):
    """Put a per-frame pulse trace (at the frames' own times, starting at 0) on an even 30 Hz grid.

    Returns (grid (M,), signal (M,), measured (M,)): measured is 1 where the signal is real and
    0 in gaps (the signal is 0 there, so a gap adds nothing to a spectrum). A per-frame quality
    weight turns doubtful frames down (never up beyond 1).
    """
    grid = np.arange(0.0, float(t[-1]) + 1e-9, 1.0 / FS)
    w = np.asarray(weight, float)
    keep = np.isfinite(trace) & (w > 0)
    sig, wt = np.zeros(len(grid)), np.zeros(len(grid))
    if keep.sum() < 3 * FS:
        return grid, sig, wt
    tu, xu = t[keep], trace[keep] * np.minimum(1.0, w[keep] / np.median(w[keep]))
    # A straight line between neighbouring frames. Grid points inside a gap longer than 0.25 s
    # are guesses, not measurements: they get weight 0.
    vals = np.interp(grid, tu, xu)
    after = np.clip(np.searchsorted(tu, grid, side="right"), 1, len(tu) - 1)
    ok = (tu[after] - tu[after - 1] <= 0.25) & (grid >= tu[0]) & (grid <= tu[-1])
    # Each unbroken stretch on its own: keep 0.7-6.5 Hz (the heart band, plus room for the 2nd
    # harmonic of fast rates). Treating stretches separately stops a jump across a gap from
    # ringing into the spectrum; each stretch is faded in and out over 0.5 s for the same reason.
    edges = np.flatnonzero(np.diff(np.concatenate([[0], ok.astype(int), [0]])))
    ramp = int(0.5 * FS)
    fade_in = 0.5 - 0.5 * np.cos(np.pi * np.arange(ramp) / ramp)
    for a, b in zip(edges[::2], edges[1::2]):
        if b - a < 2 * FS:  # too short to say anything about a rhythm
            continue
        fade = np.ones(b - a)
        fade[:ramp], fade[-ramp:] = fade_in, fade_in[::-1]
        sig[a:b] = bandpass(vals[a:b], FS, 0.7, high_hz) * fade
        wt[a:b] = 1.0
    return grid, sig, wt


def movement_on_grid(t: np.ndarray, face: np.ndarray, move: np.ndarray, aspect: float, grid: np.ndarray,
                     high_hz: float = 6.5) -> np.ndarray:
    """How the face moves in the picture, as signals on the grid (M, 4) in units of the face's width.

    move: (N, 4) face_movement() per frame. Channels out: left-right and up-down position of the
    face's middle, its size (towards / away from the camera) and its tilt. Zero where no face was
    found. (The place to add the phone's gyroscope as further channels.)
    """
    ok = np.isfinite(move).all(axis=1) & np.asarray(face, bool)
    if ok.sum() < 2 * FS:
        return np.zeros((len(grid), 0))
    m = move[ok]
    w0 = np.median(m[:, 2])
    channels = [
        m[:, 0] / w0,  # left-right
        m[:, 1] * aspect / w0,  # up-down (y is a fraction of the picture's height)
        m[:, 2] / w0,  # size
        0.5 * m[:, 3],  # tilt x 0.5: turning by 0.01 rad moves the cheeks by about 0.5% of the face's width
    ]
    tu = t[ok]
    after = np.clip(np.searchsorted(tu, grid, side="right"), 1, len(tu) - 1)
    good = (tu[after] - tu[after - 1] <= 0.25) & (grid >= tu[0]) & (grid <= tu[-1])
    out = np.zeros((len(grid), len(channels)))
    edges = np.flatnonzero(np.diff(np.concatenate([[0], good.astype(int), [0]])))
    for c, v in enumerate(channels):
        g = np.interp(grid, tu, v)
        for a, b in zip(edges[::2], edges[1::2]):
            if b - a >= 2 * FS:  # same band as the pulse, each unbroken stretch on its own
                out[a:b, c] = bandpass(g[a:b] - g[a:b].mean(), FS, 0.7, high_hz)
    return out


# --------------------------------------------------------------------------- the evidence map

_BASES: dict = {}


def _basis(n: int, freqs_hz: np.ndarray) -> np.ndarray:
    """Waves of exactly the rates in our list, n samples long: multiplying a window by these
    gives its spectrum at those rates (a Fourier transform without rounding to a fixed grid)."""
    key = (n, len(freqs_hz), float(freqs_hz[0]), float(freqs_hz[-1]))
    if key not in _BASES:
        _BASES[key] = np.exp(-2j * np.pi * np.outer(np.arange(n), freqs_hz) / FS)
    return _BASES[key]


def evidence_map(grid, sig, measured, movement, p=None):
    """The time-frequency map the tracker walks through.

    Returns (times (K,), E (K, F), weight (K,), sway (K, F)):
      times   the END of each window (it covers the `window_s` seconds before), so column k only
              uses data up to times[k].
      E       evidence for each rate in each window: the spectrum's power at that rate (plus half
              the power at twice the rate), divided by the window's average over all rates.
              1 = "as much as a typical rate here"; a clear pulse gives 5-10 at its rate.
      weight  share of the window (faded at its ends) that was actually measured, 0..1.
      sway    sway_discount() for each window and rate.
    """
    p = {**P, **(p or {})}
    L = int(round(p["window_s"] * FS))
    step = int(round(p["step_s"] * FS))
    first = min(L, max(step, int(4 * FS)))  # first column after 4 s (half-filled, so lower weight)
    ends = np.arange(first, len(grid) + 1, step)
    if len(ends) == 0 or ends[-1] != len(grid):
        ends = np.append(ends, len(grid))  # always end with a window that ends "now"
    times = grid[ends - 1]
    # Taper (Hann window): fade each window in and out so its hard edges don't smear the spectrum.
    taper = np.hanning(L)
    f1 = BPMS / 60.0
    B1, B2 = _basis(L, f1), _basis(L, 2 * f1)
    segs, weight = np.zeros((len(ends), L)), np.zeros(len(ends))
    for k, e in enumerate(ends):
        s = max(0, e - L)
        seg, ok = sig[s:e], measured[s:e]
        segs[k, L - len(seg):] = seg  # a window that starts before the data: zeros in front
        weight[k] = np.sum(taper[L - len(seg):] * ok) / np.sum(taper)
    segs *= taper
    x1, x2 = segs @ B1, segs @ B2  # spectra at each rate f and at 2f
    num = np.abs(x1) ** 2 + p["harmonic"] * np.abs(x2) ** 2
    E = num / np.maximum(num.mean(axis=1, keepdims=True), 1e-30)
    sway = sway_discount(movement, ends, L, taper, B1, p["sway_ref"])
    return times, E, weight, sway


def sway_discount(movement, ends, L, taper, basis, sway_ref):
    """(K, F) factor 0..1: how much to believe a colour rhythm at each rate, given how much the
    face swayed in the picture at that same rate in that window.

    Why: when the face moves back and forth, the skin regions slide over the face and through
    the light, and the colour follows the movement. That makes a strong, steady "rhythm" at the
    movement's rate that looks just like a pulse. If the face moved by 2% of its width at a rate,
    a colour rhythm at that rate gets half the weight; 6% -> a tenth; the pulse of a face that
    holds still (sway well under 1%) keeps nearly all of it.
    """
    if movement.shape[1] == 0 or sway_ref <= 0:
        return np.ones((len(ends), basis.shape[1]))
    segs = np.zeros((len(ends), L, movement.shape[1]))
    for k, e in enumerate(ends):
        s = max(0, e - L)
        segs[k, L - (e - s):] = movement[s:e]
    segs *= taper[None, :, None]
    # size (in % of the face's width) of a back-and-forth movement at each rate, per channel
    K, _, C = segs.shape
    spec = segs.transpose(0, 2, 1).reshape(K * C, L) @ basis  # (K*C, F)
    amp = 2 * np.abs(spec).reshape(K, C, -1) / taper.sum() * 100
    sway = np.sqrt((amp ** 2).sum(axis=1))
    return 1.0 / (1.0 + (sway / sway_ref) ** 2)


# --------------------------------------------------------------------------- following the rate

def transition_matrix(p=None):
    """T[i, j] = chance that the rate moves from BPMS[i] to BPMS[j] in one step (step_s seconds).

    Mostly a small random drift (a bell curve, walk_bpm per sqrt(second)); with a small chance
    (`jump` per second) it jumps anywhere, so that a wrong lock can be let go of.
    """
    p = {**P, **(p or {})}
    sd = p["walk_bpm"] * np.sqrt(p["step_s"])
    d = BPMS[:, None] - BPMS[None, :]
    T = np.exp(-0.5 * (d / sd) ** 2)
    # Every row scaled by the same number: rows near 42 or 180 have fewer neighbours, and scaling
    # them separately would make the band's edges "sticky".
    T /= T.sum(axis=1).max()
    eps = p["jump"] * p["step_s"]
    return (1 - eps) * T + eps / len(BPMS)


def _loglik(E, weight, p):
    """How much each window's evidence counts (in log-probability units).

    For one sine in white noise, the chance that the sine is at rate f grows like exp(E(f)) for a
    spectrum normalised as ours (Bretthorst 1988). Our windows overlap (a new one every 0.5 s,
    each 10 s long), so the same data would be counted 20 times over: each window counts
    step/window of that. A half-measured window counts half.
    """
    return p["beta"] * (p["step_s"] / p["window_s"]) * weight[:, None] * E


def forward(E, weight, p=None):
    """Running belief over the rate after each window, using only that window and earlier ones."""
    p = {**P, **(p or {})}
    T, ll = transition_matrix(p), _loglik(E, weight, p)
    belief = np.full(len(BPMS), 1.0 / len(BPMS))  # before any data: every rate equally likely
    out = np.zeros_like(ll)
    for k in range(len(ll)):
        if k:
            belief = belief @ T  # let the rate drift for one step
        belief = belief * np.exp(ll[k] - ll[k].max())  # weigh in this window's evidence
        belief /= belief.sum()
        out[k] = belief
    return out


def forward_backward(E, weight, p=None):
    """Belief over the rate at each window given the WHOLE recording, not only what came before.

    The forward pass (above) carries what earlier windows said forward in time. A second pass
    runs from the end to the start and carries what LATER windows say back in time. Multiplying
    the two gives, for every moment, the belief of someone who has seen everything. It cannot
    be done live (it needs the future); it is for looking at a recording afterwards. A stretch
    where the pulse is hidden is then filled in from both sides instead of from one.
    """
    p = {**P, **(p or {})}
    T, ll = transition_matrix(p), _loglik(E, weight, p)
    alpha = forward(E, weight, p)
    post = alpha.copy()
    later = np.ones(len(BPMS))  # what the windows after k say about the rate at k
    for k in range(len(ll) - 2, -1, -1):
        later = T @ (np.exp(ll[k + 1] - ll[k + 1].max()) * later)
        later /= later.sum()
        g = alpha[k] * later
        post[k] = g / g.sum()
    return post


def answer(belief, halfwidth):
    """(rate, share) from a belief: the most likely rate, refined to the belief's centre within
    +-halfwidth, and the share of the belief within that distance."""
    i = int(np.argmax(belief))
    near = np.abs(BPMS - BPMS[i]) <= halfwidth
    mass = float(belief[near].sum())
    return float(np.sum(BPMS[near] * belief[near]) / max(mass, 1e-12)), mass


def follow(t_s, trace, weight, face, usable, move, aspect, p=None) -> dict | None:
    """The rate "now" (at the last frame), following it through everything given.

    t_s (N,) frame times, seconds; trace, weight (N,) from clean.clean_trace; face (N,) a face
    was found; usable (N,) at least P["min_fraction"] of the regions were measured; move (N, 4)
    face_movement() per frame (NaN without a face); aspect = picture height / width.

    Returns None when nothing can be said (under 3 s of face, or no usable frame for
    max_coast_s), else a dict:
      bpm         the rate
      confidence  share of the belief within 6 a minute of it x share of the last window that
                  was measured x the sway discount at that rate (0..1)
      settled     the first of those three factors alone: how much the belief has made up its mind
      measured    the second: share of the last 10 s that was measured
      sway        the third: 1 = the face did not sway at this rate
    """
    p = {**P, **(p or {})}
    t = np.asarray(t_s, np.float64)
    face = np.asarray(face, bool)
    usable = np.asarray(usable, bool) & face
    if not len(t) or face.sum() < 3 * FS or not usable.any():
        return None
    t = t - t[0]
    if t[-1] - t[usable][-1] > p["max_coast_s"]:
        return None
    grid, sig, measured = trace_on_grid(t, np.asarray(trace, float), np.asarray(weight, float))
    movement = movement_on_grid(t, face, np.asarray(move, float), aspect, grid)
    _, E, w, sway = evidence_map(grid, sig, measured, movement, p)
    if not (w > 0).any():
        return None
    belief = forward(E, w, p)[-1]
    bpm, mass = answer(belief, 60.0 / p["window_s"])  # +-6 a minute: "the same peak" for a 10 s window
    discount = float(np.interp(bpm, BPMS, sway[-1]))
    return {"bpm": bpm, "confidence": mass * float(w[-1]) * discount, "settled": mass,
            "measured": float(w[-1]), "sway": discount}


def follow_whole(t_s, trace, weight, face, usable, move, aspect, p=None) -> dict | None:
    """The rate at every moment of a whole stretch, each judged with what came before AND after.

    Same inputs as follow(). Returns None when nothing can be said (under 3 s of face, nothing
    measured), else a dict of arrays, one entry per window (a new one every P["step_s"]):
      t_s         the END of each window, seconds from the first frame given
      bpm         the rate
      confidence  share of the belief within 6 a minute of it x share of that window that was
                  measured x the sway discount at that rate (0..1), as follow()
      settled, measured, sway   those three factors on their own
    A window in which nothing was measured still gets a rate (carried in from both sides) with
    measured 0 and so confidence 0.
    """
    p = {**P, **(p or {})}
    t = np.asarray(t_s, np.float64)
    face = np.asarray(face, bool)
    usable = np.asarray(usable, bool) & face
    if not len(t) or face.sum() < 3 * FS or not usable.any():
        return None
    t = t - t[0]
    grid, sig, measured = trace_on_grid(t, np.asarray(trace, float), np.asarray(weight, float))
    movement = movement_on_grid(t, face, np.asarray(move, float), aspect, grid)
    times, E, w, sway = evidence_map(grid, sig, measured, movement, p)
    if not (w > 0).any():
        return None
    belief = forward_backward(E, w, p)
    found = [answer(b, 60.0 / p["window_s"]) for b in belief]
    bpm = np.array([f[0] for f in found])
    settled = np.array([f[1] for f in found])
    discount = np.array([np.interp(bpm[k], BPMS, sway[k]) for k in range(len(bpm))])
    return {"t_s": times, "bpm": bpm, "confidence": settled * w * discount, "settled": settled,
            "measured": w, "sway": discount}
