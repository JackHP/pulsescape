// The live "blood signal" of each skin area, on the phone (nothing extra is
// sent or stored). The pulse view (pulseface.js) is built on this.
//
// For each area (a patch or a region), every frame:
//   1. Its colour relative to its own recent average (an average that adapts
//      over ~1.5 s), so slow light changes don't matter.
//   2. One number: (red + blue) / 2 - green. More blood darkens green most,
//      so this goes UP with each heartbeat. A change of brightness (camera
//      exposure, a nod) moves red, green and blue alike and cancels out.
//   3. A band-pass filter keeps only 0.7-3 Hz (42-180 BPM): the same kind of
//      Butterworth filter as the server's, but run forwards only, because
//      live we can't wait for the future. A forwards-only filter shifts the
//      timing a little: at 72 BPM the result runs ~70 ms ahead of the real
//      colour change (tests/js_magnify.mjs measures it).
//
// A region is a few hundred pixels, so its own signal is noisy: on its own
// it shimmers. That's why the pulse view doesn't show it directly.

// butter(2, [0.7, 3.0], "bandpass", fs=30, output="sos") from scipy, as
// [b0, b1, b2, a0, a1, a2] per section (tests/test_magnify_phone.py checks them).
export const SOS = [
  [0.0428579544455, 0.085715908891, 0.0428579544455, 1.0, -1.3527549634, 0.594166318843],
  [1.0, -2.0, 1.0, 1.0, -1.82684782905, 0.852418088715],
];
export const FS = 30; // the filter assumes ~30 frames per second (the camera's rate)
const MEAN_TAU_S = 1.5;
const WARMUP_FRAMES = 60; // 2 s for the filter to settle before anything is shown
const RESET_AFTER_MISSING = 15; // 0.5 s without a face: start again

/** Was this area really measured in this frame (some pixels, a usable colour)? */
export function measured(s) {
  return !!s && s.count > 0 && s.r > 0 && s.g > 0 && s.b > 0;
}

export class RegionMagnifier {
  constructor(n) {
    this.n = n;
    this.reset();
  }

  reset() {
    this.mean = null; // each area's recent average colour: [r, g, b, r, g, b, ...]
    this.state = new Float64Array(this.n * SOS.length * 2);
    this.missing = 0;
    this.frames = 0;
  }

  /**
   * stats: this frame's averages ([{r, g, b, count}], one per area, always in
   * the same order), or anything else when there's no face. Returns each
   * area's blood signal (a fraction: 0.003 = 0.3% more than usual), or null
   * while settling.
   */
  update(stats) {
    if (!Array.isArray(stats) || stats.length !== this.n) {
      if (++this.missing > RESET_AFTER_MISSING) this.reset();
      return null;
    }
    this.missing = 0;
    const alpha = 1 - Math.exp(-1 / (FS * MEAN_TAU_S));
    if (!this.mean) this.mean = Float64Array.from(stats.flatMap((s) => [s.r, s.g, s.b]));
    const out = new Float32Array(this.n);
    for (let i = 0; i < this.n; i++) {
      const s = stats[i];
      if (!measured(s)) continue; // not measured now: hold
      const m = 3 * i;
      this.mean[m] += alpha * (s.r - this.mean[m]);
      this.mean[m + 1] += alpha * (s.g - this.mean[m + 1]);
      this.mean[m + 2] += alpha * (s.b - this.mean[m + 2]);
      const rel = (v, k) => v / this.mean[m + k] - 1;
      let x = (rel(s.r, 0) + rel(s.b, 2)) / 2 - rel(s.g, 1);
      for (let k = 0; k < SOS.length; k++) {
        // One filter section ("transposed direct form II": two numbers of memory).
        const [b0, b1, b2, , a1, a2] = SOS[k];
        const z = (i * SOS.length + k) * 2;
        const y = b0 * x + this.state[z];
        this.state[z] = b1 * x - a1 * y + this.state[z + 1];
        this.state[z + 1] = b2 * x - a2 * y;
        x = y;
      }
      out[i] = x;
    }
    this.frames++;
    return this.frames > WARMUP_FRAMES ? out : null;
  }
}
