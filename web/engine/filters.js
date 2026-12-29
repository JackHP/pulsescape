// Band-pass filter: keep only the frequencies a heart rate can have.
// The JavaScript twin of pulsescape/signal/filters.py: keep the two in step.
//
// A signal can be thought of as many slow and fast waves added together. The
// pulse repeats 0.7 to 4 times a second. Slower changes (light drifting, the
// head moving slowly) and faster ones (camera noise) are unwanted. A band-pass
// filter lets the wanted band through and suppresses the rest.
//
// Two parts:
//   DESIGN  which numbers make a filter for "0.7 to 4 Hz at 30 samples a
//           second". Done in Python (scipy) and stored in filter_table.js.
//   RUN     apply those numbers to a signal. That is this file.
//
// The filter is a chain of small stages ("second-order sections"). Each stage
// makes every output sample from the current input sample and two remembered
// numbers (its state), which it then updates.
//
// Zero-phase: a filter run forwards delays the wave a little. Running it a
// second time BACKWARDS over the result delays it by the same amount the other
// way, so the wave ends up where it was. To keep the two ends from wobbling
// (the filter starting "cold"), the signal is first lengthened at both ends
// with a mirrored copy of itself, and the extra is cut off afterwards.
// (scipy.signal.sosfiltfilt, step for step.)
import { FILTERS } from "./filter_table.js";

const STAGE_PAD = 3; // pad by 3 x (2 x stages + 1) samples at each end, as the Python does

/** One pass through all stages. x is changed in place; zi scaled by `start` is each stage's starting state. */
function runStages(sos, zi, x, start) {
  for (let s = 0; s < sos.length; s++) {
    const [b0, b1, b2, , a1, a2] = sos[s];
    let z0 = zi[s][0] * start;
    let z1 = zi[s][1] * start;
    for (let i = 0; i < x.length; i++) {
      const v = x[i];
      const y = b0 * v + z0;
      z0 = b1 * v - a1 * y + z1;
      z1 = b2 * v - a2 * y;
      x[i] = y;
    }
  }
}

/**
 * Zero-phase Butterworth band-pass (order 3) of x (Float64Array or array), as a new Float64Array.
 * Only the designs in filter_table.js exist: another sample rate or band must be added in
 * pulsescape/engine_table.py first.
 */
export function bandpass(x, fs, lowHz = 0.7, highHz = 4.0) {
  const design = FILTERS[`${fs}|${lowHz}|${highHz}`];
  if (!design) throw new Error(`no band-pass design for ${fs} samples a second, ${lowHz}-${highHz} Hz (add it in pulsescape/engine_table.py)`);
  const { sos, zi } = design;
  const n = x.length;
  if (n === 0) return new Float64Array(0);
  // Very short inputs can't be padded by the full amount.
  const pad = Math.min(STAGE_PAD * (2 * sos.length + 1), n - 1);
  // Lengthen both ends with the signal mirrored through its end point ("odd extension"):
  // the padded signal passes smoothly through the first and last sample.
  const ext = new Float64Array(n + 2 * pad);
  for (let i = 0; i < pad; i++) {
    ext[i] = 2 * x[0] - x[pad - i];
    ext[pad + n + i] = 2 * x[n - 1] - x[n - 2 - i];
  }
  for (let i = 0; i < n; i++) ext[pad + i] = x[i];
  // Forwards, starting as if the first value had been there for ever; then backwards, likewise.
  runStages(sos, zi, ext, ext[0]);
  ext.reverse();
  runStages(sos, zi, ext, ext[0]);
  ext.reverse();
  return ext.slice(pad, pad + n);
}
