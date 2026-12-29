// Turn unevenly timed frames into evenly spaced samples.
// The JavaScript twin of pulsescape/signal/resample.py: keep the two in step.
//
// Why: filters and the Fourier transform assume samples exactly every 1/30 s.
// Real frames wobble by a millisecond or two, and some are missing.
// How: lay down an even time grid and, for each grid point, draw a straight
// line between the two real frames either side of it and read off the value
// there (linear interpolation). Across a long gap that line is guesswork, so
// grid points inside gaps longer than MAX_GAP_S are marked invalid.
export const DEFAULT_FS = 30.0; // samples per second on the even grid
export const MAX_GAP_S = 0.25;

/**
 * tMs: n frame times (ms). values: Float64Array(n * c), row per frame.
 * Returns {m, t (Float64Array m, seconds from the first frame), out (Float64Array m * c),
 * valid (Uint8Array m)}. Throws when fewer than two frames have different times.
 */
export function resampleUniform(tMs, values, n, c, fs = DEFAULT_FS, maxGapS = MAX_GAP_S) {
  // Frames should already be in order; be safe (a stable sort keeps equal times in arrival order).
  const order = Array.from({ length: n }, (_, i) => i).sort((a, b) => tMs[a] - tMs[b]);
  const t = [];
  const rows = [];
  for (const i of order) {
    const s = (tMs[i] - tMs[order[0]]) / 1000.0;
    if (t.length && !(s - t[t.length - 1] > 0)) continue; // drop repeated timestamps
    t.push(s);
    rows.push(i);
  }
  const k = t.length;
  if (k < 2) throw new Error("need at least two frames with different times");

  // The grid: 0, 1/fs, 2/fs ... up to (not including) the last frame's time.
  const step = 1.0 / fs;
  const m = Math.ceil(t[k - 1] / step);
  const grid = new Float64Array(m);
  for (let i = 0; i < m; i++) grid[i] = i * step;

  const out = new Float64Array(m * c);
  const valid = new Uint8Array(m);
  let after = 1; // index of the first real frame later than the grid point
  for (let i = 0; i < m; i++) {
    while (after < k - 1 && t[after] <= grid[i]) after++;
    const t0 = t[after - 1];
    const span = t[after] - t0;
    const share = (grid[i] - t0) / span; // how far along the line between the two frames
    const a = rows[after - 1] * c;
    const b = rows[after] * c;
    for (let j = 0; j < c; j++) out[i * c + j] = values[a + j] + share * (values[b + j] - values[a + j]);
    valid[i] = span <= maxGapS ? 1 : 0;
  }
  return { m, t: grid, out, valid };
}
