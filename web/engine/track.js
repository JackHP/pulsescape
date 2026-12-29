// Follow the heart rate through time instead of trusting each window's tallest peak.
// The JavaScript twin of pulsescape/signal/track.py (the live path: follow and the steps it
// calls; forward_backward and follow_whole, for looking at a whole recording afterwards, are
// not here). The Python file is the reference: keep the two in step,
// tests/test_engine_track.py compares their numbers.
//
// The idea in one paragraph
// -------------------------
// The window pipeline looks at the last 10 s, finds the tallest peak of the spectrum and
// calls that the heart rate. When the pulse is weak, the tallest peak is often noise, and it
// jumps around from one window to the next. A heart rate, on the other hand, changes slowly.
// So instead of deciding each window on its own, we keep a running belief: "how likely is
// each rate from 42 to 180 a minute, right now?" Each new window's spectrum nudges that
// belief towards the rates it shows; between windows the belief is allowed to drift a little
// (a heart speeds up or slows down gradually) and, rarely, to jump. This is a hidden Markov
// model (HMM): the "hidden" thing is the true rate, the "observations" are the spectra. Live,
// it runs forward in time only (it can't see the future).
//
// The confidence is how much of that belief sits close to the answer, times how much of the
// last window was actually measured, times a discount when the face swayed in the picture at
// that same rate (the tracker cannot tell a steady sway rhythm from a pulse; see
// swayDiscount).
//
// Every parameter is in P below, with the reason for its value.
//
// Estimates from an experimental setup; nothing here is a medical measurement.
import { bandpass } from "./filters.js";

export const FS = 30.0; // samples per second of the even grid everything is put on
const GRID_STEP = 1.0 / FS;
/** The rates considered: 42 to 180 a minute in steps of a half. */
export const BPMS = (() => {
  const out = new Float64Array(Math.ceil((180.01 - 42.0) / 0.5));
  for (let i = 0; i < out.length; i++) out[i] = 42.0 + i * 0.5;
  return out;
})();
const F = BPMS.length;

export const P = {
  // A window of 10 s, as the window pipeline: it can just tell apart rates 6 a minute apart.
  windowS: 10.0,
  // A new column of the map every 0.5 s. Only costs time; 0.25 or 1 s gave the same results.
  stepS: 0.5,
  // A frame is usable if at least half of the regions were measured. In hand-held clips most
  // frames have a few regions missing; requiring all of them threw away the stretch where the
  // pulse was.
  minFraction: 0.5,
  // Evidence for rate f also counts half the power at 2f: a pulse wave is not a pure sine, its
  // 2nd harmonic is real evidence for f (and this keeps 2f from winning on its own).
  harmonic: 0.5,
  // How strongly one window's spectrum pulls the belief. 1 = what the maths says for a sine in
  // white noise (see logLikelihood); larger values made the confidence over-sure on hand-held clips.
  beta: 1.0,
  // How far the rate may wander: a random walk of 1.5 a minute per sqrt(second) (about 5 in 10 s).
  walkBpm: 1.5,
  // Chance per second that the rate jumps anywhere: lets the tracker let go of a wrong rate.
  jump: 0.01,
  // Keep saying the last rate for at most 10 s after the face was lost (with falling
  // confidence); after that, "can't say". (The live display is stricter.)
  maxCoastS: 10.0,
  // Don't be sure of a rate at which the face sways in the picture: confidence x 1 / (1 +
  // (sway / 2%)^2), sway = how far the face moves back and forth at that rate, in % of the
  // face's width. In still clips the true pulse came with up to 1.4% sway (the head bobs a
  // little with each beat); the strong false rhythms of hand-held clips came with 4-30%.
  swayRef: 2.0,
};

// --------------------------------------------------------------------------- small helpers

/** Round to the nearest whole number, exact halves to the even one (as Python's round does). */
function roundHalfEven(x) {
  const down = Math.floor(x);
  const rest = x - down;
  if (rest < 0.5) return down;
  if (rest > 0.5) return down + 1;
  return down % 2 === 0 ? down : down + 1;
}

/** Middle value of the first m entries of values (a sorted copy is made; the input is left alone). */
function median(values, m) {
  const sorted = values.slice(0, m).sort();
  const half = m >> 1;
  return m % 2 ? sorted[half] : (sorted[half - 1] + sorted[half]) / 2;
}

/**
 * Values at the grid's times from values (xu) known at the times tu (len of them, rising): a
 * straight line between neighbouring known points; before the first and after the last, the
 * first / last value (numpy's interp). grid rises too, so one walk through both lists does it.
 */
function onGrid(grid, tu, xu, len, out) {
  let j = 0; // how many of the known times are at or before the grid point
  for (let m = 0; m < grid.length; m++) {
    const g = grid[m];
    while (j < len && tu[j] <= g) j++;
    if (j === 0) out[m] = xu[0];
    else if (j === len || tu[j - 1] === g) out[m] = xu[j - 1];
    else out[m] = ((xu[j] - xu[j - 1]) / (tu[j] - tu[j - 1])) * (g - tu[j - 1]) + xu[j - 1];
  }
  return out;
}

/**
 * The unbroken stretches of the grid: runs of grid points that lie between two known times
 * (tu, len of them) at most 0.25 s apart. A grid point inside a longer gap is a guess, not a
 * measurement. Returns [start, end, start, end, ...] (end = one past the stretch's last point).
 */
function stretches(grid, tu, len) {
  const runs = [];
  let j = 0;
  let start = -1;
  for (let m = 0; m < grid.length; m++) {
    const g = grid[m];
    while (j < len && tu[j] <= g) j++;
    const after = Math.min(Math.max(j, 1), len - 1); // the known time after this grid point
    const ok = tu[after] - tu[after - 1] <= 0.25 && g >= tu[0] && g <= tu[len - 1];
    if (ok && start < 0) start = m;
    if (!ok && start >= 0) {
      runs.push(start, m);
      start = -1;
    }
  }
  if (start >= 0) runs.push(start, grid.length);
  return runs;
}

// --------------------------------------------------------------------------- input signals

/**
 * Four numbers that say where one frame's face is in the picture: the middle (x, y, as
 * fractions of the picture), the width (fraction of the picture's width) and the tilt of the
 * line between the outer eye corners (radians).
 * landmarks: the face mesh, x, y, z of each point one after the other (Float64Array or array).
 */
export function faceMovement(landmarks) {
  const points = landmarks.length / 3;
  let sumX = 0, sumY = 0, minX = Infinity, maxX = -Infinity;
  for (let i = 0; i < points; i++) {
    const x = landmarks[3 * i];
    sumX += x;
    sumY += landmarks[3 * i + 1];
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
  }
  const tilt = Math.atan2(landmarks[3 * 263 + 1] - landmarks[3 * 33 + 1], landmarks[3 * 263] - landmarks[3 * 33]);
  return Float64Array.of(sumX / points, sumY / points, maxX - minX, tilt);
}

/**
 * Put a per-frame pulse trace (at the frames' own times, starting at 0) on an even 30 Hz grid.
 *
 * Returns {grid, signal, measured} (Float64Arrays of the same length): measured is 1 where
 * the signal is real and 0 in gaps (the signal is 0 there, so a gap adds nothing to a
 * spectrum). A per-frame quality weight turns doubtful frames down (never up beyond 1).
 */
export function traceOnGrid(t, trace, weight, highHz = 6.5) {
  const n = t.length;
  const size = Math.ceil((t[n - 1] + 1e-9) / GRID_STEP);
  const grid = new Float64Array(size);
  for (let m = 0; m < size; m++) grid[m] = m * GRID_STEP;
  const signal = new Float64Array(size);
  const measured = new Float64Array(size);
  // The frames to use: a real trace value and a weight above 0.
  const tu = new Float64Array(n);
  const xu = new Float64Array(n);
  const wu = new Float64Array(n);
  let len = 0;
  for (let i = 0; i < n; i++) {
    if (Number.isFinite(trace[i]) && weight[i] > 0) {
      tu[len] = t[i];
      xu[len] = trace[i];
      wu[len++] = weight[i];
    }
  }
  if (len < 3 * FS) return { grid, signal, measured };
  const typical = median(wu, len);
  for (let i = 0; i < len; i++) xu[i] *= Math.min(1.0, wu[i] / typical);
  // A straight line between neighbouring frames. Grid points inside a gap longer than 0.25 s
  // are guesses, not measurements: they get weight 0.
  const values = onGrid(grid, tu, xu, len, new Float64Array(size));
  // Each unbroken stretch on its own: keep 0.7-6.5 Hz (the heart band, plus room for the 2nd
  // harmonic of fast rates). Treating stretches separately stops a jump across a gap from
  // ringing into the spectrum; each stretch is faded in and out over 0.5 s for the same reason.
  const ramp = Math.floor(0.5 * FS);
  const runs = stretches(grid, tu, len);
  for (let q = 0; q < runs.length; q += 2) {
    const a = runs[q], b = runs[q + 1];
    if (b - a < 2 * FS) continue; // too short to say anything about a rhythm
    const kept = bandpass(values.subarray(a, b), FS, 0.7, highHz);
    for (let i = 0; i < ramp; i++) {
      const fade = 0.5 - 0.5 * Math.cos((Math.PI * i) / ramp);
      kept[i] *= fade;
      kept[b - a - 1 - i] *= fade;
    }
    signal.set(kept, a);
    measured.fill(1.0, a, b);
  }
  return { grid, signal, measured };
}

/**
 * How the face moves in the picture, as signals on the grid in units of the face's width.
 *
 * t: frame times (starting at 0); face: Uint8Array(n), a face was found; move: Float64Array(n*4),
 * faceMovement() per frame (NaN without a face); aspect = picture height / width.
 * Returns Float64Array(grid.length * 4), per grid point the 4 channels: left-right and up-down
 * position of the face's middle, its size (towards / away from the camera) and its tilt. Zero
 * where no face was found. Returns null when there is under 2 s of face to go on ("no
 * channels" in the Python). (The place to add the phone's gyroscope as further channels.)
 */
export function movementOnGrid(t, face, move, aspect, grid, highHz = 6.5) {
  const n = t.length;
  const size = grid.length;
  const tu = new Float64Array(n);
  const rows = new Int32Array(n); // which frames have a face and four real numbers
  let len = 0;
  for (let i = 0; i < n; i++) {
    const at = 4 * i;
    if (face[i] && Number.isFinite(move[at]) && Number.isFinite(move[at + 1]) && Number.isFinite(move[at + 2]) && Number.isFinite(move[at + 3])) {
      tu[len] = t[i];
      rows[len++] = i;
    }
  }
  if (len < 2 * FS) return null;
  const widths = new Float64Array(len);
  for (let i = 0; i < len; i++) widths[i] = move[4 * rows[i] + 2];
  const w0 = median(widths, len); // the face's usual width: the unit everything is measured in
  const runs = stretches(grid, tu, len);
  const out = new Float64Array(size * 4);
  const v = new Float64Array(len);
  const g = new Float64Array(size);
  for (let c = 0; c < 4; c++) {
    for (let i = 0; i < len; i++) {
      const value = move[4 * rows[i] + c];
      if (c === 0) v[i] = value / w0; // left-right
      else if (c === 1) v[i] = (value * aspect) / w0; // up-down (y is a fraction of the picture's height)
      else if (c === 2) v[i] = value / w0; // size
      else v[i] = 0.5 * value; // tilt x 0.5: turning by 0.01 rad moves the cheeks by about 0.5% of the face's width
    }
    onGrid(grid, tu, v, len, g);
    for (let q = 0; q < runs.length; q += 2) {
      const a = runs[q], b = runs[q + 1];
      if (b - a < 2 * FS) continue;
      // Same band as the pulse, each unbroken stretch on its own (its average taken off first).
      let mean = 0;
      for (let m = a; m < b; m++) mean += g[m];
      mean /= b - a;
      const centred = new Float64Array(b - a);
      for (let m = a; m < b; m++) centred[m - a] = g[m] - mean;
      const kept = bandpass(centred, FS, 0.7, highHz);
      for (let m = a; m < b; m++) out[4 * m + c] = kept[m - a];
    }
  }
  return out;
}

// --------------------------------------------------------------------------- the evidence map

const waves = new Map();

/**
 * Waves of exactly the given rates (Hz), n samples long: multiplying a window by these and
 * adding up gives its spectrum at those rates (a Fourier transform without rounding to a
 * fixed grid). Each wave comes as a cosine and a sine (the two together say how strong the
 * rhythm is whatever its timing). Rate f's wave starts at entry f * n of cos and sin.
 */
function basis(n, freqsHz) {
  const key = `${n}|${freqsHz.length}|${freqsHz[0]}|${freqsHz[freqsHz.length - 1]}`;
  if (!waves.has(key)) {
    const cos = new Float64Array(freqsHz.length * n);
    const sin = new Float64Array(freqsHz.length * n);
    const perSample = 1.0 / FS;
    for (let f = 0; f < freqsHz.length; f++) {
      for (let i = 0; i < n; i++) {
        const angle = (-2 * Math.PI * (i * freqsHz[f])) * perSample; // in numpy's order of operations
        cos[f * n + i] = Math.cos(angle);
        sin[f * n + i] = Math.sin(angle);
      }
    }
    waves.set(key, { cos, sin });
  }
  return waves.get(key);
}

/**
 * The fade-in / fade-out curve of a window (Hann window, numpy's hanning): 0 at both ends, 1
 * in the middle, so a window's hard edges don't smear the spectrum.
 */
function hann(length) {
  const out = new Float64Array(length);
  if (length === 1) out[0] = 1.0;
  else for (let i = 0; i < length; i++) out[i] = 0.5 + 0.5 * Math.cos((Math.PI * (1 - length + 2 * i)) / (length - 1));
  return out;
}

const windowSetups = new Map();

/** What every window of one length shares: its taper, the taper's sum, and the waves at each rate f and at 2f. */
function windowSetup(length) {
  if (!windowSetups.has(length)) {
    const taper = hann(length);
    let taperSum = 0;
    for (let i = 0; i < length; i++) taperSum += taper[i];
    const f1 = BPMS.map((bpm) => bpm / 60.0);
    const f2 = f1.map((f) => 2 * f);
    windowSetups.set(length, { taper, taperSum, at1: basis(length, f1), at2: basis(length, f2) });
  }
  return windowSetups.get(length);
}

/**
 * Where each window ENDS on a grid of `size` points (one past its last point), and how long a
 * window is: a new window every stepS, the first after 4 s (half-filled, so lower weight),
 * and always one that ends "now".
 */
function windowEnds(size, p) {
  const length = roundHalfEven(p.windowS * FS);
  const step = roundHalfEven(p.stepS * FS);
  if (!(step >= 1 && length >= 1)) throw new Error("track: windowS and stepS must each be at least one grid step (1/30 s)");
  const first = Math.min(length, Math.max(step, Math.floor(4 * FS)));
  const ends = [];
  for (let e = first; e <= size; e += step) ends.push(e);
  if (ends.length === 0 || ends[ends.length - 1] !== size) ends.push(size);
  return { ends, length };
}

/** E and weight of evidenceMap for the windows that end at `ends`. */
function evidence(signal, measured, ends, length, p) {
  const { taper, taperSum, at1, at2 } = windowSetup(length);
  const E = new Float64Array(ends.length * F);
  const weight = new Float64Array(ends.length);
  const seg = new Float64Array(length); // one window, faded in and out
  for (let k = 0; k < ends.length; k++) {
    const end = ends[k];
    const start = Math.max(0, end - length);
    const front = length - (end - start); // a window that starts before the data: zeros in front
    let got = 0;
    let lo = length, hi = 0; // the part of the window that is not zero (zeros add nothing to a sum)
    seg.fill(0, 0, front);
    for (let i = front; i < length; i++) {
      const at = start + i - front;
      got += taper[i] * measured[at];
      seg[i] = signal[at] * taper[i];
      if (seg[i] !== 0) {
        if (i < lo) lo = i;
        hi = i + 1;
      }
    }
    weight[k] = got / taperSum;
    if (lo >= hi) continue; // nothing in this window: no evidence for any rate (E stays 0)
    // The spectrum at each rate f and at 2f: how strongly the window goes along with a wave
    // of that rate. Power = cosine part squared + sine part squared.
    let total = 0;
    const row = k * F;
    for (let f = 0; f < F; f++) {
      const off = f * length;
      let re1 = 0, im1 = 0, re2 = 0, im2 = 0;
      for (let i = lo; i < hi; i++) {
        const x = seg[i];
        re1 += x * at1.cos[off + i];
        im1 += x * at1.sin[off + i];
        re2 += x * at2.cos[off + i];
        im2 += x * at2.sin[off + i];
      }
      const power = re1 * re1 + im1 * im1 + p.harmonic * (re2 * re2 + im2 * im2);
      E[row + f] = power;
      total += power;
    }
    const typical = Math.max(total / F, 1e-30);
    for (let f = 0; f < F; f++) E[row + f] /= typical;
  }
  return { E, weight };
}

/**
 * Per window (ending at `ends`) and rate a factor 0..1: how much to believe a colour rhythm
 * at each rate, given how much the face swayed in the picture at that same rate in that
 * window. Returns Float64Array(ends.length * rates).
 * movement: movementOnGrid()'s result (null = nothing known about the movement: all ones).
 *
 * Why: when the face moves back and forth, the skin regions slide over the face and through
 * the light, and the colour follows the movement. That makes a strong, steady "rhythm" at the
 * movement's rate that looks just like a pulse. If the face moved by 2% of its width at a rate,
 * a colour rhythm at that rate gets half the weight; 6% -> a tenth; the pulse of a face that
 * holds still (sway well under 1%) keeps nearly all of it.
 */
export function swayDiscount(movement, ends, length, swayRef) {
  const out = new Float64Array(ends.length * F).fill(1.0);
  if (!movement || !(swayRef > 0)) return out;
  const { taper, taperSum, at1 } = windowSetup(length);
  const seg = new Float64Array(length);
  const squares = new Float64Array(F);
  for (let k = 0; k < ends.length; k++) {
    const end = ends[k];
    const start = Math.max(0, end - length);
    const front = length - (end - start);
    squares.fill(0);
    for (let c = 0; c < 4; c++) {
      let lo = length, hi = 0;
      seg.fill(0, 0, front);
      for (let i = front; i < length; i++) {
        seg[i] = movement[4 * (start + i - front) + c] * taper[i];
        if (seg[i] !== 0) {
          if (i < lo) lo = i;
          hi = i + 1;
        }
      }
      if (lo >= hi) continue;
      for (let f = 0; f < F; f++) {
        const off = f * length;
        let re = 0, im = 0;
        for (let i = lo; i < hi; i++) {
          re += seg[i] * at1.cos[off + i];
          im += seg[i] * at1.sin[off + i];
        }
        // size (in % of the face's width) of a back-and-forth movement at this rate, in this channel
        const amp = ((2 * Math.sqrt(re * re + im * im)) / taperSum) * 100;
        squares[f] += amp * amp;
      }
    }
    for (let f = 0; f < F; f++) {
      const sway = Math.sqrt(squares[f]) / swayRef;
      out[k * F + f] = 1.0 / (1.0 + sway * sway);
    }
  }
  return out;
}

/**
 * The time-frequency map the tracker walks through.
 *
 * Returns {times, E, weight, sway} for K windows and F = BPMS.length rates:
 *   times   Float64Array(K): the END of each window (it covers the windowS seconds before), so
 *           window k only uses data up to times[k].
 *   E       Float64Array(K*F), window after window: evidence for each rate in each window: the
 *           spectrum's power at that rate (plus half the power at twice the rate), divided by
 *           the window's average over all rates. 1 = "as much as a typical rate here"; a clear
 *           pulse gives 5-10 at its rate.
 *   weight  Float64Array(K): share of the window (faded at its ends) that was actually measured, 0..1.
 *   sway    Float64Array(K*F): swayDiscount() for each window and rate.
 */
export function evidenceMap(grid, signal, measured, movement, p = null) {
  p = { ...P, ...(p || {}) };
  const { ends, length } = windowEnds(grid.length, p);
  const times = Float64Array.from(ends, (e) => grid[e - 1]);
  const { E, weight } = evidence(signal, measured, ends, length, p);
  return { times, E, weight, sway: swayDiscount(movement, ends, length, p.swayRef) };
}

// --------------------------------------------------------------------------- following the rate

const transitions = new Map();

/**
 * T[i*F + j] = chance that the rate moves from BPMS[i] to BPMS[j] in one step (stepS seconds).
 *
 * Mostly a small random drift (a bell curve, walkBpm per sqrt(second)); with a small chance
 * (`jump` per second) it jumps anywhere, so that a wrong lock can be let go of.
 * (The same table is handed out again for the same parameters: don't write into it.)
 */
export function transitionMatrix(p = null) {
  p = { ...P, ...(p || {}) };
  const key = `${p.walkBpm}|${p.stepS}|${p.jump}`;
  if (!transitions.has(key)) {
    const sd = p.walkBpm * Math.sqrt(p.stepS);
    const T = new Float64Array(F * F);
    // Every row scaled by the same number (the largest row sum): rows near 42 or 180 have
    // fewer neighbours, and scaling them separately would make the band's edges "sticky".
    let largest = 0;
    for (let i = 0; i < F; i++) {
      let sum = 0;
      for (let j = 0; j < F; j++) {
        const d = (BPMS[i] - BPMS[j]) / sd;
        T[i * F + j] = Math.exp(-0.5 * (d * d));
        sum += T[i * F + j];
      }
      if (sum > largest) largest = sum;
    }
    const eps = p.jump * p.stepS;
    for (let q = 0; q < F * F; q++) T[q] = (1 - eps) * (T[q] / largest) + eps / F;
    transitions.set(key, T);
  }
  return transitions.get(key);
}

/**
 * How much each window's evidence counts (in log-probability units): the factor that E is
 * multiplied by, for a window of the given weight.
 *
 * For one sine in white noise, the chance that the sine is at rate f grows like exp(E(f)) for a
 * spectrum normalised as ours (Bretthorst 1988). Our windows overlap (a new one every 0.5 s,
 * each 10 s long), so the same data would be counted 20 times over: each window counts
 * step/window of that. A half-measured window counts half.
 */
function logLikelihood(weight, p) {
  return p.beta * (p.stepS / p.windowS) * weight;
}

/**
 * Running belief over the rate after each window, using only that window and earlier ones.
 * E: Float64Array(K*F), weight: Float64Array(K) (evidenceMap's). Returns Float64Array(K*F):
 * after each window, the chance of each rate (each window's row adds up to 1).
 */
export function forward(E, weight, p = null) {
  p = { ...P, ...(p || {}) };
  const T = transitionMatrix(p);
  const K = weight.length;
  const out = new Float64Array(K * F);
  let belief = new Float64Array(F).fill(1.0 / F); // before any data: every rate equally likely
  let drifted = new Float64Array(F);
  for (let k = 0; k < K; k++) {
    if (k) {
      // Let the rate drift for one step: the chance of rate j is the sum, over every rate i it
      // could have come from, of (chance it was at i) x (chance of moving from i to j).
      drifted.fill(0);
      for (let i = 0; i < F; i++) {
        const b = belief[i];
        const row = i * F;
        for (let j = 0; j < F; j++) drifted[j] += b * T[row + j];
      }
      [belief, drifted] = [drifted, belief];
    }
    // Weigh in this window's evidence: each rate's chance x exp(its evidence). The largest
    // evidence is taken off first so that exp never gets a huge number (the scaling to a sum
    // of 1 afterwards undoes it).
    const scale = logLikelihood(weight[k], p);
    const row = k * F;
    let top = -Infinity;
    for (let f = 0; f < F; f++) if (scale * E[row + f] > top) top = scale * E[row + f];
    let sum = 0;
    for (let f = 0; f < F; f++) {
      belief[f] *= Math.exp(scale * E[row + f] - top);
      sum += belief[f];
    }
    for (let f = 0; f < F; f++) {
      belief[f] /= sum;
      out[row + f] = belief[f];
    }
  }
  return out;
}

/**
 * [rate, share] from a belief (the chance of each rate, F numbers): the most likely rate,
 * refined to the belief's centre within +-halfwidth, and the share of the belief within that
 * distance.
 */
export function answer(belief, halfwidth) {
  let best = 0;
  for (let f = 1; f < F; f++) if (belief[f] > belief[best]) best = f;
  let mass = 0;
  let centre = 0;
  for (let f = 0; f < F; f++) {
    if (Math.abs(BPMS[f] - BPMS[best]) <= halfwidth) {
      mass += belief[f];
      centre += BPMS[f] * belief[f];
    }
  }
  return [centre / Math.max(mass, 1e-12), mass];
}

/**
 * The rate "now" (at the last frame), following it through everything given.
 *
 * t       Float64Array(n): frame times, seconds
 * trace, weight   Float64Array(n): from clean.js cleanTrace
 * face    Uint8Array(n): a face was found
 * usable  Uint8Array(n): at least P.minFraction of the regions were measured
 * move    Float64Array(n*4): faceMovement() per frame (NaN without a face)
 * aspect  picture height / width
 *
 * Returns null when nothing can be said (under 3 s of face, or no usable frame for
 * maxCoastS), else:
 *   bpm         the rate
 *   confidence  share of the belief within 6 a minute of it x share of the last window that
 *               was measured x the sway discount at that rate (0..1)
 *   settled     the first of those three factors alone: how much the belief has made up its mind
 *   measured    the second: share of the last 10 s that was measured
 *   sway        the third: 1 = the face did not sway at this rate
 */
export function follow(t, trace, weight, face, usable, move, aspect, p = null) {
  p = { ...P, ...(p || {}) };
  const n = t.length;
  let faces = 0;
  let lastUsable = -1;
  for (let i = 0; i < n; i++) {
    if (face[i]) {
      faces++;
      if (usable[i]) lastUsable = i;
    }
  }
  if (!n || faces < 3 * FS || lastUsable < 0) return null;
  const t0 = Float64Array.from(t, (v) => v - t[0]);
  if (t0[n - 1] - t0[lastUsable] > p.maxCoastS) return null;
  const { grid, signal, measured } = traceOnGrid(t0, trace, weight);
  const movement = movementOnGrid(t0, face, move, aspect, grid);
  const { ends, length } = windowEnds(grid.length, p);
  const { E, weight: w } = evidence(signal, measured, ends, length, p);
  if (!w.some((v) => v > 0)) return null;
  const K = ends.length;
  const belief = forward(E, w, p).subarray((K - 1) * F, K * F);
  const [bpm, mass] = answer(belief, 60.0 / p.windowS); // +-6 a minute: "the same peak" for a 10 s window
  // Only the newest window's sway is asked for (the Python works it out for every window and
  // then uses the last one: the same number, for a small part of the work).
  const sway = swayDiscount(movement, [ends[K - 1]], length, p.swayRef);
  // The discount at the answer's rate, which lies between two rates of the list.
  const discount = onGrid(Float64Array.of(bpm), BPMS, sway, F, new Float64Array(1))[0];
  return { bpm, confidence: mass * w[K - 1] * discount, settled: mass, measured: w[K - 1], sway: discount };
}
