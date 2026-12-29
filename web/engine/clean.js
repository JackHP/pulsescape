// A cleaned pulse trace from the face's skin regions, made for a camera that moves.
// The JavaScript twin of pulsescape/signal/clean.py (the live path: clean_trace). The Python
// file is the reference: keep the two in step, tests/test_engine_track.py compares their numbers.
//
// Hand-held, regions slide over the skin and drop out of the picture, and the colour jumps
// with every small movement. This module makes one pulse trace from all the skin regions,
// frame by frame, on the camera's own frame times, and takes out of it what can be predicted
// from things that are NOT pulse:
//
//   1. Each region's colour as a change against its own slow trend (so a region can be
//      missing in some frames without shifting any average).
//   2. The pulse value of a frame: green minus the middle of red and blue, averaged over the
//      regions measured in that frame. A change in brightness moves all three colours alike
//      and mostly cancels; blood moves green most.
//   3. "References" that describe noise: how each region differs from the face's average (a
//      shadow or a region sliding over the skin), the red colour (brightness), and blue
//      against red/green (a second colour direction). Whatever part of the pulse trace these
//      can explain is subtracted (a least-squares fit, kept gentle by a "ridge" so the many
//      similar references can't cancel each other with huge factors).
//   4. A weight per frame: frames in which the regions disagree with each other count less.
//
// Known limit: red is used as a stand-in for brightness, but blood changes red a little too
// (about 0.4 of what it does to green). In a picture where NOTHING else changes the red
// (perfectly constant light, a made-up face), the fit subtracts part of the pulse along with
// it. No real recording so far has light that steady.
//
// The trace is the input of track.js.
//
// Estimates from an experimental setup; nothing here is a medical measurement.

export const TREND = 0.6; // seconds: how slow a colour change must be to count as "trend" (Gaussian standard deviation)
export const TREND_GRID = 12.0; // bins per second on which the slow trend is smoothed
export const RIDGE = 0.03; // how gently the references are fitted (share of each reference's energy)
export const SCATTER_FLOOR = 0.3; // an unusually quiet frame can count at most 1/0.3 times a typical one

// The big work arrays are kept between calls. This runs about once a second on a phone, and
// asking for some 10 MB of fresh memory every time would keep its memory cleaner busy.
// They are NOT emptied in between: every use below writes an entry before reading it.
const kept = {};
function work(name, length) {
  if (!kept[name] || kept[name].length < length) kept[name] = new Float64Array(length);
  return kept[name];
}

/** Round to the nearest whole number, exact halves to the even one (as numpy's rint does). */
function roundHalfEven(x) {
  const down = Math.floor(x);
  const rest = x - down;
  if (rest < 0.5) return down;
  if (rest > 0.5) return down + 1;
  return down % 2 === 0 ? down : down + 1;
}

/**
 * The bell curve used to smooth the slow trend: weights for the bins up to 4 standard
 * deviations away on each side, adding up to 1 (scipy.ndimage.gaussian_filter1d's kernel).
 */
function bellWeights(sigma) {
  const radius = Math.floor(4.0 * sigma + 0.5);
  const weights = new Float64Array(2 * radius + 1);
  let sum = 0;
  for (let x = -radius; x <= radius; x++) {
    weights[x + radius] = Math.exp((-0.5 / (sigma * sigma)) * (x * x));
    sum += weights[x + radius];
  }
  for (let i = 0; i < weights.length; i++) weights[i] /= sum;
  return { radius, weights };
}
const BELL = bellWeights(TREND * TREND_GRID);

/** Middle value of the first m entries of buf (which get sorted). m is small here (the regions of one frame). */
function median(buf, m) {
  for (let i = 1; i < m; i++) { // insertion sort: no new memory, fast for under a few hundred values
    const v = buf[i];
    let k = i - 1;
    while (k >= 0 && buf[k] > v) {
      buf[k + 1] = buf[k];
      k--;
    }
    buf[k + 1] = v;
  }
  const half = m >> 1;
  return m % 2 ? buf[half] : (buf[half - 1] + buf[half]) / 2;
}

/** Sum of a[i] * b[i] over n entries starting at offA / offB (four running sums: faster, same result to rounding). */
function dot(a, offA, b, offB, n) {
  let s0 = 0, s1 = 0, s2 = 0, s3 = 0;
  let i = 0;
  for (; i + 3 < n; i += 4) {
    s0 += a[offA + i] * b[offB + i];
    s1 += a[offA + i + 1] * b[offB + i + 1];
    s2 += a[offA + i + 2] * b[offB + i + 2];
    s3 += a[offA + i + 3] * b[offB + i + 3];
  }
  for (; i < n; i++) s0 += a[offA + i] * b[offB + i];
  return (s0 + s1) + (s2 + s3);
}

/**
 * Subtract from `pulse` (n values) the part that the k reference traces predict.
 * refs: the references one after the other (reference j is refs[j*n .. j*n+n-1]); they are
 * rescaled in place. Returns a new Float64Array(n).
 *
 * Each reference is scaled to the same size first. With many overlapping regions two
 * references can carry almost the same information; the ridge keeps their fitted factors
 * from growing large and cancelling each other.
 *
 * The fit: find the factors `coef` for which pulse - (sum of coef[j] x reference j) is as
 * small as possible. That comes down to k equations with k unknowns, gram x coef = rhs,
 * where gram[j][m] says how alike references j and m are, and rhs[j] how alike reference j
 * and the pulse trace are.
 */
function removePredictable(pulse, refs, n, k) {
  for (let j = 0; j < k; j++) {
    const off = j * n;
    let energy = 0;
    for (let i = 0; i < n; i++) energy += refs[off + i] * refs[off + i];
    const size = Math.max(Math.sqrt(energy), 1e-5);
    for (let i = 0; i < n; i++) refs[off + i] /= size;
  }
  const gram = work("gram", k * k);
  const coef = new Float64Array(k);
  for (let j = 0; j < k; j++) {
    for (let m = 0; m <= j; m++) gram[j * k + m] = dot(refs, j * n, refs, m * n, n);
    gram[j * k + j] += RIDGE;
    coef[j] = dot(refs, j * n, pulse, 0, n);
  }
  // Solve the equations (Cholesky's method, for tables that are symmetric like this one):
  // write gram as low x low-transposed, where `low` has numbers only on and below its
  // diagonal; with such a table the unknowns can be found one at a time. `low` overwrites
  // the lower half of gram.
  for (let j = 0; j < k; j++) {
    for (let m = 0; m <= j; m++) {
      let s = gram[j * k + m];
      for (let q = 0; q < m; q++) s -= gram[j * k + q] * gram[m * k + q];
      gram[j * k + m] = m === j ? Math.sqrt(s) : s / gram[m * k + m];
    }
  }
  for (let j = 0; j < k; j++) { // low x y = rhs, top to bottom
    let s = coef[j];
    for (let q = 0; q < j; q++) s -= gram[j * k + q] * coef[q];
    coef[j] = s / gram[j * k + j];
  }
  for (let j = k - 1; j >= 0; j--) { // low-transposed x coef = y, bottom to top
    let s = coef[j];
    for (let q = j + 1; q < k; q++) s -= gram[q * k + j] * coef[q];
    coef[j] = s / gram[j * k + j];
  }
  const predicted = new Float64Array(n);
  for (let j = 0; j < k; j++) {
    const c = coef[j];
    const off = j * n;
    for (let i = 0; i < n; i++) predicted[i] += refs[off + i] * c;
  }
  const out = new Float64Array(n);
  for (let i = 0; i < n; i++) out[i] = pulse[i] - predicted[i];
  return out;
}

/**
 * The whole face's cleaned pulse trace and a weight per frame.
 *
 * t      Float64Array(n): frame times in seconds, in rising order
 * rgb    Float64Array(n*r*3): region colours (frame, region, colour), NaN where not measured
 * count  Float64Array(n*r): pixels per region; 0 = not measured
 * Returns {trace: Float64Array(n), weight: Float64Array(n)}; weight 0 = nothing measured in
 * that frame.
 */
export function cleanTrace(t, rgb, count, n, r) {
  const weight = new Float64Array(n);
  // A region counts as measured in a frame when it has pixels and three real, positive colours.
  const measured = new Uint8Array(n * r);
  const seen = new Uint8Array(r);
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < r; j++) {
      const at = (i * r + j) * 3;
      const red = rgb[at], green = rgb[at + 1], blue = rgb[at + 2];
      if (count[i * r + j] > 0 && red > 0 && green > 0 && blue > 0 && red < Infinity && green < Infinity && blue < Infinity) {
        measured[i * r + j] = 1;
        seen[j] = 1;
      }
    }
  }
  const active = []; // regions measured at least once; the others are left out altogether
  for (let j = 0; j < r; j++) if (seen[j]) active.push(j);
  const ra = active.length;
  if (ra === 0) return { trace: new Float64Array(n), weight };

  // Step 1. Logarithms turn "2% brighter" into the same-sized step on light and dark regions.
  // The slow trend is a smoothed average on a coarse time grid; sums and counts are smoothed
  // separately and divided afterwards, so frames in which a region is missing add nothing to
  // its trend.
  const bins = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    const bin = roundHalfEven((t[i] - t[0]) * TREND_GRID);
    // (The Python fails on such times too. The live buffers refuse them at the door.)
    if (!(bin >= (i ? bins[i - 1] : 0))) throw new Error("cleanTrace: frame times must be real numbers in rising order");
    bins[i] = bin;
  }
  const nb = bins[n - 1] + 1;
  const used = new Uint8Array(nb); // bins that hold a frame: the trend is only needed there
  for (let i = 0; i < n; i++) used[bins[i]] = 1;
  const { radius, weights } = BELL;
  // sums: per region four rows over the time bins (log red, log green, log blue, how many
  // frames), each with `radius` empty bins in front and behind so the smoothing can run over
  // the ends (beyond the ends there is nothing: zeros).
  const row = nb + 2 * radius;
  const sums = work("sums", ra * 4 * row).fill(0, 0, ra * 4 * row);
  const colour = work("colour", n * ra * 3); // (frame, active region, colour): log colours, 0 where not measured
  for (let i = 0; i < n; i++) {
    const bin = radius + bins[i];
    for (let a = 0; a < ra; a++) {
      const at = (i * r + active[a]) * 3;
      const to = (i * ra + a) * 3;
      if (!measured[i * r + active[a]]) {
        colour[to] = colour[to + 1] = colour[to + 2] = 0;
        continue;
      }
      for (let c = 0; c < 3; c++) {
        const v = Math.log(rgb[at + c]);
        colour[to + c] = v;
        sums[(a * 4 + c) * row + bin] += v;
      }
      sums[(a * 4 + 3) * row + bin] += 1;
    }
  }
  const slow = new Float64Array(4 * nb);
  for (let a = 0; a < ra; a++) {
    // Smooth this region's four rows with the bell curve (each bin becomes a weighted average
    // of the bins up to 2.4 s around it), in the order scipy adds them up: the middle first,
    // then the pairs from the outside in.
    for (let c = 0; c < 4; c++) {
      const base = (a * 4 + c) * row + radius;
      for (let b = 0; b < nb; b++) {
        if (!used[b]) continue;
        const mid = base + b;
        let s = sums[mid] * weights[radius];
        for (let q = radius; q > 0; q--) s += (sums[mid - q] + sums[mid + q]) * weights[radius - q];
        slow[c * nb + b] = s;
      }
    }
    // The colour as a change against its trend: log colour minus (smoothed sum / smoothed count).
    for (let i = 0; i < n; i++) {
      if (!measured[i * r + active[a]]) continue;
      const b = bins[i];
      const frames = Math.max(slow[3 * nb + b], 1e-12);
      const to = (i * ra + a) * 3;
      for (let c = 0; c < 3; c++) colour[to + c] -= slow[c * nb + b] / frames;
    }
  }

  // Step 2: green minus the middle of red and blue, averaged over the measured regions.
  // The references are laid out one after the other, each n frames long: first ra x "this
  // region against the face's average", then ra x red, then ra x blue against red/green.
  const k = 3 * ra;
  const refs = work("refs", k * n);
  const pulse = new Float64Array(n);
  const regions = new Float64Array(n); // how many regions were measured in each frame
  for (let i = 0; i < n; i++) {
    let sum = 0;
    let got = 0;
    for (let a = 0; a < ra; a++) {
      const at = (i * ra + a) * 3;
      const contrast = colour[at + 1] - (colour[at] + colour[at + 2]) / 2;
      refs[a * n + i] = contrast;
      sum += contrast;
      got += measured[i * r + active[a]];
    }
    regions[i] = got;
    pulse[i] = sum / Math.max(got, 1);
    // Step 3: the references. A region's difference from the face's average describes
    // movement across the skin or a local shadow; red follows brightness; blue against the
    // red/green midpoint is a second colour direction.
    for (let a = 0; a < ra; a++) {
      const at = (i * ra + a) * 3;
      refs[a * n + i] = (refs[a * n + i] - pulse[i]) * measured[i * r + active[a]];
      refs[(ra + a) * n + i] = colour[at];
      refs[(2 * ra + a) * n + i] = colour[at + 2] - (colour[at] + colour[at + 1]) / 2;
    }
  }
  const cleaned = removePredictable(pulse, refs, n, k);

  // Step 4: if the regions disagree about a colour change, this frame votes less. The
  // disagreement is the typical distance of the regions' changes from their middle value
  // (median absolute deviation: a few badly sliding regions don't matter).
  const changes = new Float64Array(ra);
  const spread = new Float64Array(n);
  const sorted = new Float64Array(n);
  let present = 0;
  for (let i = 0; i < n; i++) {
    if (!regions[i]) continue;
    let m = 0;
    for (let a = 0; a < ra; a++) {
      if (measured[i * r + active[a]]) changes[m++] = colour[(i * ra + a) * 3 + 1] - colour[(i * ra + a) * 3];
    }
    const centre = median(changes, m);
    for (let q = 0; q < m; q++) changes[q] = Math.abs(changes[q] - centre);
    spread[i] = median(changes, m);
    sorted[present++] = spread[i];
  }
  sorted.subarray(0, present).sort();
  const half = present >> 1;
  const typical = Math.max(present % 2 ? sorted[half] : (sorted[half - 1] + sorted[half]) / 2, 1e-10);
  for (let i = 0; i < n; i++) {
    if (regions[i]) weight[i] = Math.sqrt(regions[i]) / Math.max(spread[i] / typical, SCATTER_FLOOR);
  }
  return { trace: cleaned, weight };
}
