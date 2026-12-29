// The 10 s reading: the last seconds of the three patches' colours -> a heart rate and how
// clearly it stands out of the noise.
// The JavaScript twin of pulsescape/pipeline.py (compute) with the steps it calls in
// pulsescape/signal/: pool.py, artifacts.py, methods.py (POS), heart_rate.py. Keep in step.
// Only what the phone's own display needs is here: the whole-face series with the POS method.
//
//   buffer -> even 30 Hz grid -> POS -> band-pass -> heart rate + SNR from the newest 10 s
//
// A rate is only given when the data supports one. None when: the face has been gone for over
// a second ("face_lost"); too much of the newest 10 s is missing ("gaps"); a sudden brightness
// or colour jump happened in the newest 10 s ("jump": a step rings through the band-pass
// filter and can look like a heartbeat); there is no real signal at all ("no_signal").
//
// Estimates from an experimental setup; nothing here is a medical measurement.
import { bandpass } from "./filters.js";
import { DEFAULT_FS, resampleUniform } from "./resample.js";

export const FACE = "face";
export const HR_LOW_HZ = 0.7; // 42 a minute
export const HR_HIGH_HZ = 4.0; // 240 a minute
export const WINDOW_S = 10.0;
export const MIN_VALID_FRACTION = 0.9; // no rate when over 10% of the window sits in gaps
export const MIN_SECONDS = WINDOW_S + 2.0; // a full 10 s window + 2 s for the filter to settle
export const MAX_FACE_LOST_S = 1.0;
export const MIN_PULSE_RMS = 1e-5; // smallest pulse worth measuring: 0.001% of the skin's brightness
export const COMMON_JUMP = 0.015; // every patch changes by over 1.5% in one frame
export const PATCH_JUMP = 0.03; // one patch changes by over 3% more than the others
export const WAVE_S = 10.0; // seconds of the whole face's pulse wave handed back for drawing (pipeline.py WAVE_S)
const POS_WINDOW_S = 1.6; // short enough to follow lighting changes, long enough for a beat at 40 a minute

/**
 * Combine the patches into one whole-face colour without inventing a pulse (signal/pool.py).
 * Each patch is expressed relative to its own average colour (1.0 = its usual colour), then
 * the patches are combined with FIXED weights (each patch's average pixel count): a patch
 * whose size wobbles from frame to frame can then not move the result.
 * rgb: Float64Array(n*p*3); count: Float64Array(n*p). Returns Float64Array(n*3), about 1.0.
 */
export function poolFace(rgb, count, n, p) {
  const mean = new Float64Array(p * 3);
  const weight = new Float64Array(p);
  for (let i = 0; i < n; i++) {
    for (let k = 0; k < p; k++) {
      weight[k] += count[i * p + k];
      for (let c = 0; c < 3; c++) mean[k * 3 + c] += rgb[(i * p + k) * 3 + c];
    }
  }
  let total = 0;
  for (let k = 0; k < p; k++) {
    weight[k] /= n;
    total += weight[k];
    for (let c = 0; c < 3; c++) mean[k * 3 + c] /= n;
  }
  const out = new Float64Array(n * 3);
  for (let i = 0; i < n; i++) {
    for (let k = 0; k < p; k++) {
      for (let c = 0; c < 3; c++) out[i * 3 + c] += (rgb[(i * p + k) * 3 + c] / mean[k * 3 + c]) * (weight[k] / total);
    }
  }
  return out;
}

function median(values) {
  const v = Array.from(values).sort((a, b) => a - b);
  const mid = v.length >> 1;
  return v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2;
}

/**
 * Sudden brightness or colour jumps that aren't pulse (signal/artifacts.py).
 * grid: Float64Array(m * cols * 3), evenly sampled; the first p columns are the patches.
 * Looks at rows from..m-1. Returns {common: a jump every patch shares (auto-exposure stepping,
 * a light switching), patch: a jump in one patch only (movement, a hand)}, each true/false.
 */
export function brightnessJumps(grid, m, cols, p, from) {
  let common = false;
  let patch = false;
  const change = new Float64Array(p);
  for (let i = from + 1; i < m; i++) { // (the first row has nothing before it: no change)
    for (let c = 0; c < 3; c++) {
      for (let k = 0; k < p; k++) {
        const before = grid[((i - 1) * cols + k) * 3 + c];
        change[k] = (grid[(i * cols + k) * 3 + c] - before) / before; // relative frame-to-frame change
      }
      const shared = median(change); // the part all patches agree on
      let sameDirection = true;
      for (let k = 0; k < p; k++) {
        if (Math.sign(change[k]) !== Math.sign(shared)) sameDirection = false;
        if (Math.abs(change[k] - shared) > PATCH_JUMP) patch = true;
      }
      if (Math.abs(shared) > COMMON_JUMP && sameDirection) common = true;
    }
  }
  return { common, patch };
}

/**
 * Plane-Orthogonal-to-Skin (Wang, den Brinker, Stuijk & de Haan, 2017): colour -> pulse.
 * Brightness changes scale R, G and B by the same factor; the pulse changes them by different
 * amounts (mostly green). A short window (1.6 s) slides along one sample at a time. In each:
 *   1. divide each colour by its average in the window (relative colour);
 *   2. project onto two directions that ignore brightness: s1 = G - B, s2 = -2R + G + B
 *      (each set of weights sums to zero, so an equal change in R, G, B gives 0);
 *   3. s1 and s2 each still contain some distortion (shine), with opposite signs: scaling s2
 *      to s1's size before adding cancels it while the pulse adds up: h = s1 + a * s2;
 *   4. remove h's average and add it into the output.
 * Every sample ends up estimated by several overlapping windows; they are averaged.
 * rgb: Float64Array(n*3), evenly sampled. Returns Float64Array(n), relative units (0.01 = 1%).
 */
export function pos(rgb, n, fs, windowS = POS_WINDOW_S) {
  const length = Math.min(n, Math.round(windowS * fs));
  const pulse = new Float64Array(n);
  const coverage = new Float64Array(n);
  const s1 = new Float64Array(length);
  const s2 = new Float64Array(length);
  for (let start = 0; start + length <= n; start++) {
    let mr = 0, mg = 0, mb = 0;
    for (let j = 0; j < length; j++) {
      mr += rgb[(start + j) * 3];
      mg += rgb[(start + j) * 3 + 1];
      mb += rgb[(start + j) * 3 + 2];
    }
    mr /= length; mg /= length; mb /= length;
    let m1 = 0, m2 = 0;
    for (let j = 0; j < length; j++) {
      const r = rgb[(start + j) * 3] / mr;
      const g = rgb[(start + j) * 3 + 1] / mg;
      const b = rgb[(start + j) * 3 + 2] / mb;
      s1[j] = g - b;
      s2[j] = -2 * r + g + b;
      m1 += s1[j];
      m2 += s2[j];
    }
    m1 /= length; m2 /= length;
    let v1 = 0, v2 = 0;
    for (let j = 0; j < length; j++) {
      v1 += (s1[j] - m1) ** 2;
      v2 += (s2[j] - m2) ** 2;
    }
    const sd1 = Math.sqrt(v1 / length);
    const sd2 = Math.sqrt(v2 / length);
    const alpha = sd2 > 0 ? sd1 / sd2 : 0;
    let mh = 0;
    for (let j = 0; j < length; j++) {
      s1[j] += alpha * s2[j]; // s1 now holds h
      mh += s1[j];
    }
    mh /= length;
    for (let j = 0; j < length; j++) {
      pulse[start + j] += s1[j] - mh;
      coverage[start + j] += 1;
    }
  }
  for (let i = 0; i < n; i++) pulse[i] /= Math.max(coverage[i], 1);
  return pulse;
}

/**
 * The Fourier transform, in place, of a signal whose length is a power of two (re, im).
 * It answers "how much of this signal repeats at each frequency?". This is the standard fast
 * method: sort the samples into bit-reversed order, then combine them in pairs, pairs of
 * pairs, and so on, each level with a turn of a rotating pointer.
 */
export function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let size = 2; size <= n; size <<= 1) {
    const half = size >> 1;
    const angle = (-2 * Math.PI) / size;
    for (let k = 0; k < half; k++) {
      const wr = Math.cos(angle * k);
      const wi = Math.sin(angle * k);
      for (let start = 0; start < n; start += size) {
        const a = start + k;
        const b = a + half;
        const xr = re[b] * wr - im[b] * wi;
        const xi = re[b] * wi + im[b] * wr;
        re[b] = re[a] - xr;
        im[b] = im[a] - xi;
        re[a] += xr;
        im[a] += xi;
      }
    }
  }
}

/**
 * Frequencies (Hz) and power of a signal (signal/heart_rate.py, spectrum).
 * The signal's ends are faded out (Hann window) so the sudden cut at its edges doesn't create
 * fake frequencies, and it is padded with zeros before the transform: that adds no
 * information but draws the spectrum on a finer grid, so the peak is read off to ~0.1 a
 * minute instead of in steps of 6.
 */
export function spectrum(x, fs, minPoints = 8192) {
  const n = x.length;
  let mean = 0;
  for (let i = 0; i < n; i++) mean += x[i];
  mean /= n;
  const nfft = Math.max(minPoints, 2 ** Math.ceil(Math.log2(n * 8)));
  const re = new Float64Array(nfft);
  const im = new Float64Array(nfft);
  for (let i = 0; i < n; i++) re[i] = (x[i] - mean) * (n > 1 ? 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1)) : 1);
  fft(re, im);
  const bins = nfft / 2 + 1;
  const freqs = new Float64Array(bins);
  const power = new Float64Array(bins);
  for (let k = 0; k < bins; k++) {
    freqs[k] = (k * fs) / nfft;
    power[k] = re[k] * re[k] + im[k] * im[k];
  }
  return { freqs, power };
}

/**
 * {bpm, snrDb} for one stretch of pulse signal (signal/heart_rate.py, peak_and_snr).
 * Heart rate = the tallest peak between 0.7 and 4 Hz. Signal-to-noise ratio = the power in
 * that peak and its harmonic (a pulse isn't a pure wave, so it also shows at twice the rate),
 * divided by all other power in the band, in decibels: 0 dB = equal, +3 dB = pulse twice the
 * rest, negative = more noise than pulse.
 */
export function peakAndSnr(x, fs) {
  const { freqs, power } = spectrum(x, fs);
  let best = -1;
  for (let k = 0; k < freqs.length; k++) {
    if (freqs[k] >= HR_LOW_HZ && freqs[k] <= HR_HIGH_HZ && (best < 0 || power[k] > power[best])) best = k;
  }
  const f0 = freqs[best];
  // A Hann window of T seconds smears a pure tone over +-2/T Hz: that much either side of the
  // peak and of its harmonic counts as "pulse".
  const halfWidth = 2.0 / (x.length / fs);
  let signal = 0;
  let noise = 0;
  for (let k = 0; k < freqs.length; k++) {
    const f = freqs[k];
    const isPulse = Math.abs(f - f0) <= halfWidth || Math.abs(f - 2 * f0) <= halfWidth;
    if (isPulse && f >= HR_LOW_HZ - halfWidth) signal += power[k];
    if (!isPulse && f >= HR_LOW_HZ && f <= HR_HIGH_HZ) noise += power[k];
  }
  return { bpm: f0 * 60.0, snrDb: noise > 0 ? 10 * Math.log10(signal / noise) : Infinity };
}

const round1 = (x) => (x === null || !Number.isFinite(x) ? null : Number(x.toFixed(1)));

/**
 * The 10 s reading from a snapshot of the patch buffer (pipeline.py, compute).
 * snap: {n, p, tMs (Float64Array n), rgb (Float64Array n*p*3), count (Float64Array n*p),
 * usable (Uint8Array n: a face with every patch measured)}.
 * Returns the same fields as the server's results message that the display rule reads:
 * {status: "warming_up", seconds, needed} or {status: "ok", seconds, valid, problem,
 * face_lost_s, face_fraction, series: {face: {bpm, snr_db, wave}}}.
 * wave: the whole face's pulse over the last WAVE_S seconds, fs samples a second, in percent
 * of the skin's brightness, the newest last (as the server sends it to the viewer). It is there
 * even when no rate is given: a page can draw what the rate was looked for in.
 */
export function compute(snap, fs = DEFAULT_FS) {
  const { n, p, tMs, rgb, count, usable } = snap;
  const ok = [];
  for (let i = 0; i < n; i++) if (usable[i]) ok.push(i);
  const haveS = ok.length > 1 ? (tMs[ok[ok.length - 1]] - tMs[ok[0]]) / 1000 : 0.0;
  const base = { type: "results", method: "pos", fs, face_fraction: n ? Number((ok.length / n).toFixed(3)) : 0 };
  if (haveS < MIN_SECONDS || ok.length < fs * MIN_SECONDS) {
    return { ...base, status: "warming_up", seconds: round1(haveS), needed: MIN_SECONDS };
  }
  // Only the frames with a face reach the maths.
  const k = ok.length;
  const t = new Float64Array(k);
  const colours = new Float64Array(k * p * 3);
  const pixels = new Float64Array(k * p);
  ok.forEach((i, row) => {
    t[row] = tMs[i];
    colours.set(rgb.subarray(i * p * 3, (i + 1) * p * 3), row * p * 3);
    pixels.set(count.subarray(i * p, (i + 1) * p), row * p);
  });
  const face = poolFace(colours, pixels, k, p);
  const cols = p + 1; // the patches, then the whole face
  const stacked = new Float64Array(k * cols * 3);
  for (let row = 0; row < k; row++) {
    stacked.set(colours.subarray(row * p * 3, (row + 1) * p * 3), row * cols * 3);
    stacked.set(face.subarray(row * 3, row * 3 + 3), (row * cols + p) * 3);
  }
  const { m, out: grid, valid } = resampleUniform(t, stacked, k, cols * 3, fs);

  const measure = Math.min(m, Math.round(WINDOW_S * fs));
  // Without this check the "newest 10 s" would quietly become "the last 10 s before the face
  // left", and an old number would look live.
  const faceLostS = (tMs[n - 1] - tMs[ok[k - 1]]) / 1000;
  const faceNow = faceLostS <= MAX_FACE_LOST_S;
  let good = 0;
  for (let i = m - measure; i < m; i++) good += valid[i];
  const gapsOk = good / measure >= MIN_VALID_FRACTION;
  const jumps = brightnessJumps(grid, m, cols, p, m - measure);
  const jumped = jumps.common || jumps.patch; // the face pools every patch

  const faceRgb = new Float64Array(m * 3);
  for (let i = 0; i < m; i++) for (let c = 0; c < 3; c++) faceRgb[i * 3 + c] = grid[(i * cols + p) * 3 + c];
  const pulse = bandpass(pos(faceRgb, m, fs), fs);
  const recent = pulse.subarray(m - measure);
  let bpm = null;
  let snr = null;
  if (faceNow && gapsOk && !jumped && hasSignal(recent)) {
    const found = peakAndSnr(recent, fs);
    if (Number.isFinite(found.snrDb)) [bpm, snr] = [found.bpm, found.snrDb]; // (no noise at all: not a real measurement)
  }
  let problem = null;
  if (!faceNow) problem = "face_lost";
  else if (!gapsOk) problem = "gaps";
  else if (jumped) problem = "jump";
  else if (bpm === null) problem = "no_signal";
  // The wave for drawing: the band-passed pulse of the last WAVE_S seconds, in percent of the
  // skin's brightness (a heartbeat is about 0.1-0.5%), with any gap written as 0 (pipeline.py).
  const waveN = Math.min(m, Math.round(WAVE_S * fs));
  const wave = Array.from(pulse.subarray(m - waveN), (v) => (Number.isFinite(v * 100) ? Math.round(v * 1e6) / 1e4 : 0));
  return {
    ...base,
    status: "ok",
    seconds: round1(haveS),
    series: { [FACE]: { bpm: round1(bpm), snr_db: round1(snr), wave } },
    valid: problem === null,
    problem,
    face_lost_s: round1(faceLostS),
  };
}

function hasSignal(x) {
  let sum = 0;
  for (let i = 0; i < x.length; i++) {
    if (!Number.isFinite(x[i])) return false;
    sum += x[i] * x[i];
  }
  return Math.sqrt(sum / x.length) >= MIN_PULSE_RMS;
}
