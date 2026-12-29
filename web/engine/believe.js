// Is this heart rate believable? A check on a rate that the pulse maths proposes.
//
// This file is the JavaScript twin of pulsescape/confidence/believe.py, so the
// same check can run in the phone's browser. The Python file is the reference:
// the two must be kept in step, line of thought for line of thought, and
// tests/test_engine_believe.py checks that they give the same numbers.
// Plain JavaScript, no dependencies, no build step (Safari and Node).
//
// The pulse maths always finds SOME strongest rhythm in the face's colour, and
// its signal-to-noise figure only says how much that rhythm stands out. A
// hand-held camera's shake stands out too. This module does not look for a
// rate. It takes the proposed rate and asks questions a real pulse can answer
// and a shake or a flicker mostly cannot, using the last 10 seconds of the
// face's skin regions:
//
//   colour     Does the rhythm have blood's colours? Blood changes green most,
//              blue less, red least, all in step. A change in light or shading
//              changes all three about equally.
//   halves     Do the left and right halves, and the upper and lower halves,
//              of the face each show the rhythm, in step with the whole face?
//              A pulse is everywhere at once; a shadow sliding over one cheek
//              is not.
//   regions    Do most single regions show it, in step?
//   motion     Is it NOT the rhythm of the face's own movement in the picture
//              (position, size, tilt of the line between the eyes), and is the
//              picture reasonably still?
//   stability  Is it there in the first 5 seconds and in the last 5 seconds?
//   coverage   Was enough of the 10 seconds actually measured?
//   harmonic   Is there also a rhythm at twice the rate? A heartbeat is not a
//              pure wave, so it has one. Only ever a small bonus: a faint pulse
//              has no visible harmonic.
//
// Each answer is a score from 0 (no) to 1 (yes); together they give one
// confidence, 0..1. From 0.5 the rate is "believed".
//
// A word used below: a SPECTRUM says how strong each rhythm is in a signal
// (how much there is at 60 a minute, at 61, ...). Each of its numbers is
// "complex": it has a size (how strong) and an angle (when in the beat the
// rhythm peaks). Two signals are "in step" at a rate when their angles agree.
// JavaScript has no complex numbers, so each one is kept here as two plain
// numbers, called `re` and `im` (its "real" and "imaginary" part). Think of an
// arrow on paper: re is how far it points right, im how far up; its length is
// the size, its direction the angle.
//
// How the data comes in (the same layout in every module of web/engine/):
//   data = { n, r, t, rgb, count, face, eyes }
//   n      number of frames, r number of skin regions
//   t      Float64Array(n): frame times in seconds (the phone's clock; uneven is fine)
//   rgb    Float64Array(n*r*3): mean colour of each region, frame after frame,
//          region after region, red-green-blue; NaN where not measured
//   count  Float64Array(n*r): pixels averaged per region (0 = not measured)
//   face   Uint8Array(n): was a face found in the frame
//   eyes   Float64Array(n*4*2): the EYE_POINTS of the face mesh as fractions of
//          the picture (x, y); NaN without a face
//
// Estimates from an experimental setup; nothing here is a medical measurement.

export const WINDOW_S = 10.0; // the stretch of time looked at
const SAMPLE_FPS = 30.0; // the camera's frame rate, for counting how much was measured
const RATE_STEP_HZ = 0.05; // spacing of the rhythms looked at (3 a minute)
export const MIN_BPM = 42.0; // rates the check covers
export const MAX_BPM = 180.0;
const BAND_HZ = [0.7, 3.0]; // 42 to 180 a minute: where a rival rhythm is looked for
const PEAK_SUPPORT = 0.65; // full marks when the rate is at least ~0.88 as strong as the strongest rhythm
const COLOUR_TOLERANCE = 0.5;
const MOTION_STEP = 0.003; // movement per frame (as a share of the eyes' distance) that starts to count
const MOTION_PENALTY = 0.7;
const REGION_SHARE = 0.5;
const FRAME_SHARE = 0.65; // share of the 10 s that must be measured for full marks
const HARMONIC_BONUS = 0.10;
const HARMONIC_FLOOR = 0.03;
const AGREEMENT_EXPONENT = 0.4;
export const BELIEVED_FROM = 0.5;
const MIN_FRAMES = 2 * SAMPLE_FPS; // fewer measured frames than this in the window: nothing can be checked

// The four eye corners in the face mesh: they move less with expression than the mouth does.
export const EYE_POINTS = [33, 133, 362, 263];

// The checks that can each lower the confidence, with what to tell the person when one fails.
export const REASONS = {
  colour: "its colours are not blood's, more like a change in light or shading",
  halves: "the parts of the face don't agree on it",
  regions: "too few areas of the face show it",
  motion: "it matches how the face moves in the picture",
  stability: "it comes and goes within 10 seconds",
  coverage: "too little of the face was measured",
};
export const TOO_LITTLE = "too little of the face was measured in the last 10 seconds";
export const OUT_OF_RANGE = `the check covers ${MIN_BPM.toFixed(0)} to ${MAX_BPM.toFixed(0)} a minute`;

// --- small helpers -----------------------------------------------------------------------------

// 0 at `low`, 1 at `high`, a straight line between.
function ramp(value, low, high) {
  return Math.min(Math.max((value - low) / (high - low), 0), 1);
}

// The larger of two numbers, decided the way Python's max(a, b) decides it
// (keep the first unless the second is really larger).
function larger(a, b) {
  return b > a ? b : a;
}

// Round to the nearest whole number; exactly halfway goes to the even one
// (2.5 -> 2, 3.5 -> 4). JavaScript's Math.round sends halves upward instead,
// and numpy does it this way, so it is spelled out.
function roundHalfEven(x) {
  const below = Math.floor(x);
  const rest = x - below;
  if (rest < 0.5) return below;
  if (rest > 0.5) return below + 1;
  return below % 2 === 0 ? below : below + 1;
}

// The middle value of a list (for an even count: halfway between the two
// middle ones). Sorts the given array in place.
function median(values) {
  const n = values.length;
  if (n === 0) return NaN;
  values.sort();
  if (Number.isNaN(values[n - 1])) return NaN; // sorting puts a NaN last
  const half = n >> 1;
  return n % 2 ? values[half] : (values[half - 1] + values[half]) / 2;
}

// Divide one complex number by another: [re, im] of (aRe + i aIm) / (bRe + i bIm).
// The steps are in the same order as numpy takes them, so the last digits agree.
function divide(aRe, aIm, bRe, bIm) {
  if (Math.abs(bRe) >= Math.abs(bIm)) {
    const ratio = bIm / bRe;
    const scale = 1.0 / (bRe + bIm * ratio);
    return [(aRe + aIm * ratio) * scale, (aIm - aRe * ratio) * scale];
  }
  const ratio = bRe / bIm;
  const scale = 1.0 / (bIm + bRe * ratio);
  return [(aRe * ratio + aIm) * scale, (aIm * ratio - aRe) * scale];
}

// --- the spectrum ------------------------------------------------------------------------------

// How strong each rhythm in `hz` is in each column of `values`, between `start` and `end`.
//
// t: times in seconds, one per row, as the camera took the frames (uneven,
// with gaps). values: rows x `columns` numbers, row after row; NaN where a
// column was not measured. Works on the real times, so nothing has to be
// invented to fill gaps. Returns { re, im }, each hz.length x columns (rhythm
// after rhythm); a column measured too rarely gives 0.
function spectrum(t, values, columns, hz, start, end) {
  const rows = t.length;
  const rhythms = hz.length;
  // Fade the window in and out (a "Hann taper"): a stretch cut off sharply
  // at its ends looks as if it contained rhythms that aren't there.
  // x is the time within the window, from -0.5 (its start) to +0.5 (its end).
  const x = new Float64Array(rows);
  const taper = new Float64Array(rows);
  const middle = (start + end) / 2;
  const length = end - start;
  for (let i = 0; i < rows; i++) {
    x[i] = (t[i] - middle) / length;
    const c = Math.cos(Math.PI * x[i]);
    taper[i] = c * c;
  }

  // Take out each column's level and its slope over the window, so slow
  // changes in light or pose don't leak into the rhythms. Only measured
  // values count, each with the taper's weight.
  // First the level (the weighted average) and the average time of the measured values.
  const total = new Float64Array(columns); // how much weight was measured
  const timeMean = new Float64Array(columns);
  const level = new Float64Array(columns);
  for (let i = 0; i < rows; i++) {
    const weight = taper[i];
    const xi = x[i];
    const row = i * columns;
    for (let j = 0; j < columns; j++) {
      const v = values[row + j];
      if (Number.isFinite(v)) {
        total[j] += weight;
        timeMean[j] += xi * weight;
        level[j] += weight * v;
      }
    }
  }
  const denominator = new Float64Array(columns);
  for (let j = 0; j < columns; j++) {
    denominator[j] = Math.max(total[j], 1e-12);
    timeMean[j] /= denominator[j];
    level[j] /= denominator[j];
  }
  // Then the slope: how much the column rises per unit of time (a weighted straight-line fit).
  const slope = new Float64Array(columns);
  const spread = new Float64Array(columns);
  for (let i = 0; i < rows; i++) {
    const weight = taper[i];
    const xi = x[i];
    const row = i * columns;
    for (let j = 0; j < columns; j++) {
      const v = values[row + j];
      if (Number.isFinite(v)) {
        const timeDelta = xi - timeMean[j];
        slope[j] += weight * (timeDelta * (v - level[j]));
        spread[j] += weight * (timeDelta * timeDelta);
      }
    }
  }
  for (let j = 0; j < columns; j++) slope[j] /= Math.max(spread[j], 1e-12);
  // What is left of each value without level and slope, faded by the taper (0 where not measured).
  const residual = new Float64Array(rows * columns);
  for (let i = 0; i < rows; i++) {
    const weight = taper[i];
    const xi = x[i];
    const row = i * columns;
    for (let j = 0; j < columns; j++) {
      const v = values[row + j];
      if (Number.isFinite(v)) {
        residual[row + j] = weight * (v - level[j] - (xi - timeMean[j]) * slope[j]);
      }
    }
  }

  // Compare the signal with a wave of each rate (a Fourier sum on the real
  // times): multiply every value by where the wave is at that moment (its
  // cosine for re, its sine for im) and add up. A signal that rises and falls
  // with the wave adds up to a lot; anything else mostly cancels.
  const re = new Float64Array(rhythms * columns);
  const im = new Float64Array(rhythms * columns);
  const turn = new Float64Array(rows); // the wave's angle per frame, for a rate of 1 a second
  for (let i = 0; i < rows; i++) turn[i] = -2 * Math.PI * (t[i] - end);
  for (let k = 0; k < rhythms; k++) {
    const rate = hz[k];
    const out = k * columns;
    for (let i = 0; i < rows; i++) {
      const angle = turn[i] * rate;
      const c = Math.cos(angle);
      const s = Math.sin(angle);
      const row = i * columns;
      for (let j = 0; j < columns; j++) {
        const v = residual[row + j];
        re[out + j] += c * v;
        im[out + j] += s * v;
      }
    }
  }
  // Scale to the size of the swing. With this taper a fully measured column
  // has half its plain weight. Columns with less than a fifth of that are dropped.
  const tooLittle = (SAMPLE_FPS * (end - start)) / 10;
  for (let j = 0; j < columns; j++) {
    const scale = total[j] < tooLittle ? 0 : 2 / denominator[j];
    for (let k = 0; k < rhythms; k++) {
      const at = k * columns + j;
      if (scale === 0) {
        re[at] = 0;
        im[at] = 0;
      } else {
        re[at] *= scale;
        im[at] *= scale;
      }
    }
  }
  return { re, im };
}

// How well a rhythm holds up against the strongest one around: 0..1.
function support(candidate, strongest) {
  const ratio = candidate / Math.max(strongest, 1e-12);
  return ramp(ratio, PEAK_SUPPORT / 2, Math.min(1.0, 1.35 * PEAK_SUPPORT));
}

// Green minus the middle of red and blue, for every rhythm and region.
//
// The same relative change in all three colours (brightness) cancels;
// green changing more than the others, as blood makes it, survives.
// rgbSpectrum: { re, im } of rhythms x regions x 3. Returns { re, im } of rhythms x regions.
function pulseOf(rgbSpectrum, rhythms, regions) {
  const re = new Float64Array(rhythms * regions);
  const im = new Float64Array(rhythms * regions);
  for (let at = 0; at < rhythms * regions; at++) {
    const from = at * 3;
    re[at] = rgbSpectrum.re[from + 1] - (rgbSpectrum.re[from] + rgbSpectrum.re[from + 2]) / 2;
    im[at] = rgbSpectrum.im[from + 1] - (rgbSpectrum.im[from] + rgbSpectrum.im[from + 2]) / 2;
  }
  return { re, im };
}

// The whole face per rhythm: the average of `pulse` over the regions.
function faceAverage(pulse, rhythms, regions) {
  const re = new Float64Array(rhythms);
  const im = new Float64Array(rhythms);
  for (let k = 0; k < rhythms; k++) {
    let sumRe = 0;
    let sumIm = 0;
    for (let g = 0; g < regions; g++) {
      sumRe += pulse.re[k * regions + g];
      sumIm += pulse.im[k * regions + g];
    }
    re[k] = sumRe / regions;
    im[k] = sumIm / regions;
  }
  return { re, im };
}

// --- the single checks -------------------------------------------------------------------------

// The whole face's red, green, blue at the proposed rate (each complex). 0..1: blood-like?
function colourScore(redRe, redIm, greenRe, greenIm, blueRe, blueIm) {
  if (Math.hypot(greenRe, greenIm) < 1e-12) return 0.0;
  // Measure red and blue against green. A small positive number = a weaker
  // swing in step with green (blood). Near 1 = as strong as green
  // (brightness). An "imaginary" part = out of step with green.
  [redRe, redIm] = divide(redRe, redIm, greenRe, greenIm);
  [blueRe, blueIm] = divide(blueRe, blueIm, greenRe, greenIm);
  const bright = larger(redRe, blueRe);
  const contrast = ramp(1 - bright, 0, COLOUR_TOLERANCE);
  const order = ramp(blueRe - redRe, -COLOUR_TOLERANCE / 2, COLOUR_TOLERANCE / 4);
  const outOfStep = larger(larger(larger(Math.abs(redIm), Math.abs(blueIm)), -redRe), -blueRe);
  const inStep = 1 - ramp(outOfStep, COLOUR_TOLERANCE / 3, COLOUR_TOLERANCE);
  const direct = Math.pow(contrast * order * inStep, 1 / 3);

  // Shading can add the same swing to all three colours on top of a real
  // pulse and hide blood's signature. So also test what is left after
  // taking red's swing out of the others: blue's should then lie between
  // red's and green's, in step. A tiny leftover gets little credit.
  const greenRedRe = 1 - redRe; // green minus red (green is 1 after the division above)
  const greenRedIm = -redIm;
  const greenRedSize = Math.hypot(greenRedRe, greenRedIm);
  const channelSpan = greenRedSize / larger(larger(1, Math.hypot(redRe, redIm)), Math.hypot(blueRe, blueIm));
  let blueRedRe = 0;
  let blueRedIm = 0;
  if (greenRedSize > 1e-12) {
    [blueRedRe, blueRedIm] = divide(blueRe - redRe, blueIm - redIm, greenRedRe, greenRedIm);
  }
  // How far blue is from lying on the straight stretch between red (0) and green (1).
  const departure = Math.hypot(blueRedRe - Math.min(Math.max(blueRedRe, 0), 1), blueRedIm);
  const chromatic = ramp(channelSpan, COLOUR_TOLERANCE / 4, COLOUR_TOLERANCE);
  const shape = 1 - ramp(departure, COLOUR_TOLERANCE / 4, COLOUR_TOLERANCE);
  return larger(direct, 0.8 * chromatic * shape);
}

// The remainder of a / b that is never negative for a positive b (what
// Python's and numpy's % give; JavaScript's % keeps the sign of a).
function positiveRemainder(a, b) {
  const rest = a % b;
  return rest < 0 ? rest + b : rest;
}

// The face's movement in the picture, from the four eye corners.
//
// eyes: the data's eye corners (all frames); face: was a face found (all
// frames); frames: which frames to take; aspect: picture height / width.
// Returns frames.length x 4: position x and y (in eye-distances), log of the
// size, and the tilt of the line between the eyes (radians); NaN rows without
// a face. (The phone's gyroscope would be a fifth kind of track; not used yet.)
export function movementTracks(eyes, face, frames, aspect) {
  const rows = frames.length;
  const midX = new Float64Array(rows);
  const midY = new Float64Array(rows);
  const axisX = new Float64Array(rows);
  const axisY = new Float64Array(rows);
  const width = new Float64Array(rows);
  const valid = new Uint8Array(rows);
  const widths = []; // the eye-distances of the valid frames, for their median
  for (let i = 0; i < rows; i++) {
    const from = frames[i] * 8;
    // The two corners of one eye, then the two of the other. y times the
    // aspect: the same units across and down.
    const x0 = eyes[from], y0 = eyes[from + 1] * aspect;
    const x1 = eyes[from + 2], y1 = eyes[from + 3] * aspect;
    const x2 = eyes[from + 4], y2 = eyes[from + 5] * aspect;
    const x3 = eyes[from + 6], y3 = eyes[from + 7] * aspect;
    const leftX = (x0 + x1) / 2, leftY = (y0 + y1) / 2; // the middle of one eye
    const rightX = (x2 + x3) / 2, rightY = (y2 + y3) / 2; // the middle of the other
    axisX[i] = rightX - leftX; // the line from eye to eye
    axisY[i] = rightY - leftY;
    midX[i] = (leftX + rightX) / 2; // the point between the eyes
    midY[i] = (leftY + rightY) / 2;
    width[i] = Math.sqrt(axisX[i] * axisX[i] + axisY[i] * axisY[i]);
    const finite = Number.isFinite(x0) && Number.isFinite(y0) && Number.isFinite(x1) && Number.isFinite(y1)
      && Number.isFinite(x2) && Number.isFinite(y2) && Number.isFinite(x3) && Number.isFinite(y3);
    if (face[frames[i]] && finite && width[i] > 0) {
      valid[i] = 1;
      widths.push(width[i]);
    }
  }
  const tracks = new Float64Array(rows * 4).fill(NaN);
  if (widths.length === 0) return tracks;
  const usualWidth = median(Float64Array.from(widths));
  // The tilt is an angle, and angles jump from +180 to -180 degrees when the
  // line turns past "straight left". "Unwrapping" undoes such jumps: whenever
  // the angle leaps by more than half a turn from one valid frame to the
  // next, whole turns are added so that it continues smoothly.
  let previous = 0;
  let correction = 0;
  let first = true;
  for (let i = 0; i < rows; i++) {
    if (!valid[i]) continue;
    const angle = Math.atan2(axisY[i], axisX[i]);
    if (!first) {
      const step = angle - previous;
      let wrapped = positiveRemainder(step + Math.PI, 2 * Math.PI) - Math.PI; // the step, brought into -180..180 degrees
      if (wrapped === -Math.PI && step > 0) wrapped = Math.PI;
      if (!(Math.abs(step) < Math.PI)) correction += wrapped - step;
    }
    first = false;
    previous = angle;
    tracks[i * 4] = midX[i] / usualWidth;
    tracks[i * 4 + 1] = midY[i] / usualWidth;
    tracks[i * 4 + 2] = Math.log(width[i]);
    tracks[i * 4 + 3] = angle + correction;
  }
  return tracks;
}

// 1 = the rate is not a rhythm of the face's movement and the picture is still; lower otherwise.
// band: Uint8Array, 1 for the rhythms between 42 and 180 a minute.
function motionScore(t, tracks, hz, candidate, band, start, end) {
  const rows = t.length;
  const rhythms = hz.length;
  // Does a movement track have an unusually strong rhythm right at this rate?
  const moving = spectrum(t, tracks, 4, hz, start, end);
  let inBand = 0;
  for (let k = 0; k < rhythms; k++) inBand += band[k];
  const bandPowers = new Float64Array(inBand);
  let coincident = -Infinity;
  for (let track = 0; track < 4; track++) {
    let atRate = -Infinity; // the strongest right around the rate
    let strongest = -Infinity; // the strongest anywhere in the band
    let filled = 0;
    for (let k = 0; k < rhythms; k++) {
      const power = Math.hypot(moving.re[k * 4 + track], moving.im[k * 4 + track]);
      if (Math.abs(hz[k] - hz[candidate]) <= 1 / (end - start)) atRate = Math.max(atRate, power);
      if (band[k]) {
        strongest = Math.max(strongest, power);
        bandPowers[filled++] = power;
      }
    }
    const rhythmic = support(atRate, strongest);
    const aboveFloor = ramp(atRate / Math.max(median(bandPowers), 1e-12), 2, 5);
    // ...but a track that barely moves doesn't count, however "rhythmic".
    const amplitude = ramp(atRate * ((2 * Math.PI * hz[candidate]) / SAMPLE_FPS), MOTION_STEP / 4, MOTION_STEP);
    coincident = Math.max(coincident, rhythmic * aboveFloor * amplitude);
  }

  // And how much does the picture move from one frame to the next, at all?
  const speeds = [];
  for (let i = 0; i + 1 < rows; i++) {
    const dt = t[i + 1] - t[i];
    const stepX = tracks[(i + 1) * 4] - tracks[i * 4];
    const stepY = tracks[(i + 1) * 4 + 1] - tracks[i * 4 + 1];
    // Size and tilt changes, as movement half an eye-distance from the middle.
    const stepSize = (tracks[(i + 1) * 4 + 2] - tracks[i * 4 + 2]) * 0.5;
    const stepTilt = (tracks[(i + 1) * 4 + 3] - tracks[i * 4 + 3]) * 0.5;
    const finite = Number.isFinite(stepX) && Number.isFinite(stepY) && Number.isFinite(stepSize) && Number.isFinite(stepTilt);
    // Only frames that really follow each other count (not across a gap).
    if (finite && dt > 0 && dt < 3 / SAMPLE_FPS) {
      const distance = Math.sqrt(stepX * stepX + stepY * stepY + stepSize * stepSize + stepTilt * stepTilt);
      speeds.push(distance / (SAMPLE_FPS * dt));
    }
  }
  if (speeds.length === 0) return 0.5;
  const movement = ramp(median(Float64Array.from(speeds)), MOTION_STEP, 5 * MOTION_STEP);
  return (1 - MOTION_PENALTY * coincident) * (1 - 0.5 * movement);
}

// The rhythms to look at (in beats a second): every 3 a minute from 30 to
// 375, plus exactly the proposed rate and its double, and the two ends of the
// band. Sorted, each one only once. Every number is rounded to 8 decimals
// first, so that "the same rhythm twice" really is the same number.
function rhythmsFor(bpm) {
  const round8 = (value) => roundHalfEven(value * 1e8) / 1e8;
  const list = [];
  const steps = Math.ceil((6.25 + RATE_STEP_HZ / 2 - 0.5) / RATE_STEP_HZ);
  for (let i = 0; i < steps; i++) list.push(round8(0.5 + i * RATE_STEP_HZ));
  list.push(round8(bpm / 60), round8((2 * bpm) / 60), round8(BAND_HZ[0]), round8(BAND_HZ[1]));
  list.sort((a, b) => a - b);
  return Float64Array.from(list.filter((value, i) => i === 0 || value !== list[i - 1]));
}

// Which rhythm of `hz` is nearest to `target` (the first one, if two are equally near).
function nearest(hz, target) {
  let best = 0;
  for (let k = 1; k < hz.length; k++) {
    if (Math.abs(hz[k] - target) < Math.abs(hz[best] - target)) best = k;
  }
  return best;
}

// --- the check ---------------------------------------------------------------------------------

// The scores for a proposed rate, or null when there is too little to judge.
//
// data     the frames (see the top of this file)
// bpm      the proposed heart rate
// side     "left" / "right" per region; centreY: each region's height on a
//          standard face; aspect = picture height / width
// end      the window is the WINDOW_S seconds up to here (default: the last frame)
//
// Returns an object: the seven scores (0..1) and, for inspection,
// measured_frames, measured_fraction and supporting_regions.
export function evidence(data, bpm, { side, centreY, aspect, end = null } = {}) {
  const { n, r: regions, rgb, count, face, eyes } = data;
  if (!n || bpm === null || bpm === undefined || !Number.isFinite(bpm) || !(MIN_BPM <= bpm && bpm <= MAX_BPM)) {
    return null;
  }
  if (end === null || end === undefined) end = data.t[n - 1];
  const start = end - WINDOW_S;

  // The frames of the window, and which regions were measured in each.
  const taken = [];
  for (let f = 0; f < n; f++) {
    if (data.t[f] > start && data.t[f] <= end) taken.push(f);
  }
  const frames = Int32Array.from(taken);
  const rows = frames.length;
  const columns = regions * 3;
  const t = new Float64Array(rows);
  const valid = new Uint8Array(rows * regions);
  const timesMeasured = new Float64Array(regions); // in how many frames each region was measured
  // coverage: frames measured, and the share of the window's 1/30 s slots that
  // hold one. Counting slots, not frames: a burst of frames can't make up for
  // a gap elsewhere.
  const slots = new Set();
  let measuredFrames = 0;
  for (let i = 0; i < rows; i++) {
    const f = frames[i];
    t[i] = data.t[f];
    let any = false;
    if (face[f]) {
      for (let g = 0; g < regions; g++) {
        const from = (f * regions + g) * 3;
        if (count[f * regions + g] > 0 && Number.isFinite(rgb[from]) && Number.isFinite(rgb[from + 1]) && Number.isFinite(rgb[from + 2])) {
          valid[i * regions + g] = 1;
          timesMeasured[g] += 1;
          any = true;
        }
      }
    }
    if (any) {
      measuredFrames += 1;
      slots.add(roundHalfEven((t[i] - start) * SAMPLE_FPS));
    }
  }
  const measuredFraction = Math.min(1.0, slots.size / ((end - start) * SAMPLE_FPS));
  if (measuredFrames < MIN_FRAMES) return null;

  // Each region as a change relative to its own usual colour (0.01 = 1%
  // brighter than usual): comparable across skin tones and regions, and a
  // region dropping out for some frames can't shift an average.
  const means = new Float64Array(columns);
  for (let i = 0; i < rows; i++) {
    const f = frames[i];
    for (let g = 0; g < regions; g++) {
      if (!valid[i * regions + g]) continue;
      const from = (f * regions + g) * 3;
      means[g * 3] += rgb[from];
      means[g * 3 + 1] += rgb[from + 1];
      means[g * 3 + 2] += rgb[from + 2];
    }
  }
  for (let g = 0; g < regions; g++) {
    const times = Math.max(timesMeasured[g], 1);
    for (let c = 0; c < 3; c++) {
      const mean = means[g * 3 + c] / times;
      means[g * 3 + c] = mean > 0 ? mean : NaN;
    }
  }
  const relative = new Float64Array(rows * columns).fill(NaN);
  for (let i = 0; i < rows; i++) {
    const f = frames[i];
    for (let g = 0; g < regions; g++) {
      if (!valid[i * regions + g]) continue;
      const from = (f * regions + g) * 3;
      const to = i * columns + g * 3;
      relative[to] = rgb[from] / means[g * 3] - 1;
      relative[to + 1] = rgb[from + 1] / means[g * 3 + 1] - 1;
      relative[to + 2] = rgb[from + 2] / means[g * 3 + 2] - 1;
    }
  }

  // The rhythms to look at: every 3 a minute, plus exactly the proposed rate and its double.
  const hz = rhythmsFor(bpm);
  const rhythms = hz.length;
  const candidate = nearest(hz, bpm / 60);
  const band = new Uint8Array(rhythms);
  const inBand = [];
  for (let k = 0; k < rhythms; k++) {
    if (hz[k] >= BAND_HZ[0] && hz[k] <= BAND_HZ[1]) {
      band[k] = 1;
      inBand.push(hz[k]);
    }
  }

  const colourSpectrum = spectrum(t, relative, columns, hz, start, end); // rhythm, region, colour
  const pulse = pulseOf(colourSpectrum, rhythms, regions); // rhythm, region
  const whole = faceAverage(pulse, rhythms, regions); // the whole face
  const wholeRe = whole.re[candidate];
  const wholeIm = whole.im[candidate];

  // "In step with the whole face", for one complex number (re, im) at the
  // proposed rate: 1 when its angle is the whole face's, 0 from a quarter beat
  // apart. `guard` only keeps a division by zero away.
  const inStepWithWhole = (re, im, guard) => {
    const alignment = re * wholeRe + im * wholeIm;
    const sizes = Math.hypot(re * wholeRe - im * wholeIm, re * wholeIm + im * wholeRe);
    return ramp(alignment / guard(sizes, 1e-20), 0, 1);
  };

  // halves: left, right, upper, lower. Each must show the rate nearly as
  // strongly as its own strongest rhythm, and in step with the whole face.
  const middleHeight = median(Float64Array.from(centreY));
  const groups = [
    (g) => side[g] === "left",
    (g) => side[g] === "right",
    (g) => centreY[g] >= middleHeight,
    (g) => !(centreY[g] >= middleHeight),
  ];
  let halvesSum = 0;
  const members = new Int32Array(regions);
  for (const belongs of groups) {
    let size = 0;
    for (let g = 0; g < regions; g++) {
      if (belongs(g)) members[size++] = g;
    }
    if (size === 0) continue; // an empty half scores 0
    let strongest = -Infinity;
    let candidateRe = 0;
    let candidateIm = 0;
    for (let k = 0; k < rhythms; k++) {
      if (!band[k] && k !== candidate) continue;
      // This half's own pulse at this rhythm: the average of its regions.
      let sumRe = 0;
      let sumIm = 0;
      for (let m = 0; m < size; m++) {
        sumRe += pulse.re[k * regions + members[m]];
        sumIm += pulse.im[k * regions + members[m]];
      }
      sumRe /= size;
      sumIm /= size;
      if (band[k]) strongest = Math.max(strongest, Math.hypot(sumRe, sumIm));
      if (k === candidate) {
        candidateRe = sumRe;
        candidateIm = sumIm;
      }
    }
    const strong = support(Math.hypot(candidateRe, candidateIm), strongest);
    halvesSum += strong * inStepWithWhole(candidateRe, candidateIm, larger);
  }

  // regions: the same question of every single region.
  let regionSum = 0;
  let supportingRegions = 0;
  for (let g = 0; g < regions; g++) {
    let strongest = -Infinity;
    for (let k = 0; k < rhythms; k++) {
      if (band[k]) strongest = Math.max(strongest, Math.hypot(pulse.re[k * regions + g], pulse.im[k * regions + g]));
    }
    const re = pulse.re[candidate * regions + g];
    const im = pulse.im[candidate * regions + g];
    const score = support(Math.hypot(re, im), strongest) * inStepWithWhole(re, im, Math.max);
    regionSum += score;
    if (score >= 0.5) supportingRegions += 1;
  }

  // stability: the first and the second 5 seconds, each on its own. Five
  // seconds can't place a rate precisely, so this is a soft vote.
  const hzBand = Float64Array.from(inBand);
  const nearestInBand = nearest(hzBand, bpm / 60);
  const middle = (start + end) / 2;
  const local = [];
  for (const [a, b] of [[start, middle], [middle, end]]) {
    let partRows = 0;
    for (let i = 0; i < rows; i++) {
      if (t[i] > a && t[i] <= b) partRows += 1;
    }
    const partT = new Float64Array(partRows);
    const segment = new Float64Array(partRows * columns);
    let filled = 0;
    for (let i = 0; i < rows; i++) {
      if (!(t[i] > a && t[i] <= b)) continue;
      partT[filled] = t[i];
      segment.set(relative.subarray(i * columns, (i + 1) * columns), filled * columns);
      filled += 1;
    }
    const localSpectrum = spectrum(partT, segment, columns, hzBand, a, b);
    const localWhole = faceAverage(pulseOf(localSpectrum, hzBand.length, regions), hzBand.length, regions);
    let strongest = -Infinity;
    for (let k = 0; k < hzBand.length; k++) strongest = Math.max(strongest, Math.hypot(localWhole.re[k], localWhole.im[k]));
    const atRate = Math.hypot(localWhole.re[nearestInBand], localWhole.im[nearestInBand]);
    local.push(support(atRate, strongest));
  }

  // harmonic: something at twice the rate, standing above its surroundings
  // (and above what merely leaks over from the strong main rhythm).
  let harmonicPeak = -Infinity;
  const around = [];
  for (let k = 0; k < rhythms; k++) {
    const distance = Math.abs(hz[k] - (2 * bpm) / 60);
    const power = Math.hypot(whole.re[k], whole.im[k]);
    if (distance <= 1 / WINDOW_S) harmonicPeak = Math.max(harmonicPeak, power);
    if (distance > 2 / WINDOW_S && distance <= 0.5) around.push(power);
  }
  const background = median(Float64Array.from(around));
  const harmonicFloor = larger(larger(background, HARMONIC_FLOOR * Math.hypot(wholeRe, wholeIm)), 1e-12);

  // colour: the whole face's red, green and blue at the proposed rate (the average over the regions).
  const face3Re = [0, 0, 0];
  const face3Im = [0, 0, 0];
  for (let g = 0; g < regions; g++) {
    for (let c = 0; c < 3; c++) {
      face3Re[c] += colourSpectrum.re[(candidate * regions + g) * 3 + c];
      face3Im[c] += colourSpectrum.im[(candidate * regions + g) * 3 + c];
    }
  }
  for (let c = 0; c < 3; c++) {
    face3Re[c] /= regions;
    face3Im[c] /= regions;
  }

  const tracks = movementTracks(eyes, face, frames, aspect);
  return {
    halves: halvesSum / groups.length,
    colour: colourScore(face3Re[0], face3Im[0], face3Re[1], face3Im[1], face3Re[2], face3Im[2]),
    motion: motionScore(t, tracks, hz, candidate, band, start, end),
    stability: Math.sqrt(local[0] * local[1]),
    harmonic: ramp(harmonicPeak / harmonicFloor, 1, 4),
    coverage: ramp(measuredFraction, FRAME_SHARE / 2, FRAME_SHARE),
    regions: ramp(regionSum / regions, REGION_SHARE / 2, REGION_SHARE),
    measured_frames: measuredFrames,
    measured_fraction: measuredFraction,
    supporting_regions: supportingRegions,
  };
}

// --- from the scores to one answer -------------------------------------------------------------

// What each check contributes to the confidence (1 = no objection), in a fixed order.
function factorsOf(scores) {
  return [
    ["halves", scores.halves],
    ["colour", scores.colour],
    ["motion", scores.motion],
    ["coverage", scores.coverage],
    ["regions", scores.regions],
    // Five seconds can simply be too short for a clear peak in both halves of
    // the window: disagreement there lowers the confidence, it never vetoes.
    ["stability", 0.5 + 0.5 * scores.stability],
  ];
}

// One number 0..1 from the scores (null, i.e. nothing to judge, gives 0).
//
// The checks are multiplied, so one serious objection is enough to sink
// the result; the power softens that (five checks at 0.8 would otherwise
// multiply down to 0.33). A harmonic adds a little, never much.
export function confidence(scores) {
  if (scores === null || scores === undefined) return 0.0;
  let product = 1;
  for (const [, factor] of factorsOf(scores)) product *= factor;
  const agreement = Math.pow(product, AGREEMENT_EXPONENT);
  const harmonic = HARMONIC_BONUS * scores.harmonic;
  return agreement + harmonic * agreement * (1 - agreement);
}

// A number rounded to 2 decimals the way Python's round(x, 2) does it.
// JavaScript's toFixed agrees with Python except when the number lies exactly
// halfway between two results, which only numbers ending in eighths can
// (0.125, 0.375, ...): Python then takes the even last digit (0.125 -> 0.12),
// toFixed the upper one.
function round2(x) {
  if (Number.isInteger(x * 8) && Math.abs(x * 8) % 2 === 1) {
    const below = Math.floor(x * 100);
    return (below % 2 === 0 ? below : below + 1) / 100;
  }
  return Number(x.toFixed(2));
}

// Confidence, yes/no, and the main objection in plain words (null when believed).
//
// Ready to show on a page: plain numbers and text only.
export function verdict(scores, bpm = null) {
  if (scores === null || scores === undefined) {
    const outside = bpm !== null && bpm !== undefined && Number.isFinite(bpm) && !(MIN_BPM <= bpm && bpm <= MAX_BPM);
    return { confidence: 0.0, believed: false, weakest: null, reason: outside ? OUT_OF_RANGE : TOO_LITTLE, checks: null };
  }
  const value = confidence(scores);
  // The weakest check: the smallest factor (the first one, if two are equal).
  let weakest = null;
  let smallest = Infinity;
  for (const [name, factor] of factorsOf(scores)) {
    if (weakest === null || factor < smallest) {
      weakest = name;
      smallest = factor;
    }
  }
  const believed = value >= BELIEVED_FROM;
  const checks = {};
  for (const key of ["colour", "halves", "regions", "motion", "stability", "coverage", "harmonic"]) {
    checks[key] = round2(scores[key]);
  }
  return { confidence: round2(value), believed, weakest, reason: believed ? null : REASONS[weakest], checks };
}
