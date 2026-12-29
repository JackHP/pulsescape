// Pulse view: your own face on the phone screen, visibly pumping with each
// heartbeat. All of it happens on the phone; nothing extra is sent or stored.
// This file is the arithmetic; pulsepaint.js does the drawing.
//
// The real colour change of a heartbeat is about a thousandth of the skin's
// brightness: far too small to see. So it has to be amplified, and the hard
// part is amplifying the pulse without amplifying the noise:
//
//  1. THE BEAT comes from the three big patches (forehead, two cheeks).
//     Each is thousands of pixels, so its blood signal (magnify.js) is
//     clean. Every frame we take the MIDDLE of the three values: if one
//     patch goes wild (a hand, an ice pack, a turned head), it can't drag
//     the beat with it. This is the "reference".
//
//  2. IS THAT A HEARTBEAT AT ALL? Noise through a band-pass filter also
//     wobbles at heartbeat-like speeds. A real pulse repeats: slide the
//     last 4-10 s of the reference along itself by one beat, and by two
//     beats, and it still matches. Noise doesn't. Until the reference
//     passes this check nothing is shown (BeatCheck below). A clear pulse
//     passes after about 4 s; a faint one needs the longer stretch.
//
//  3. HOW STRONGLY EACH SMALL REGION PULSES. A region's own signal is too
//     noisy to show. But we know the rhythm (the reference), so we only ask
//     "how much of the reference is in this region's signal?" and average
//     the answer over ~15 s:
//         strength = average(region x reference) / average(reference x reference)
//     1 = pulses like the patches, 0.5 = half as much, 0 = not at all.
//     Noise isn't in step with the reference, so it averages away. (The
//     server's pulse map does the same thing more carefully; this is the
//     live, forwards-only cousin.) This is what lets a cooled patch of skin
//     show up: its colour pulses less = smaller strength = it is drawn weaker.
//     Every strength comes with a "+/-" (how much of the region's signal
//     the reference could NOT explain, shrunk by the amount of evidence).
//     Some small regions at the face's edge are too noisy to say anything:
//     a region with a big +/- is drawn like the rest of the face, not by
//     its own unreliable number (in the first sessions about 15 of 84).
//
//  4. WHAT IS DRAWN: each region gets  strength x reference, shifted up so
//     the low point of a beat is your face as it is and the high point is
//     the flush. The timing everywhere is the patches' timing; only the
//     amount differs from place to place.
//
//  5. IS IT STILL THE FACE? A hand over a cheek is skin too: same colour,
//     and it has a real pulse of its own, in step with the face. So the
//     flush is drawn over it, rightly. But it is not the cheek: what was learned
//     about the cheek must not be shown on the hand, and the hand must not
//     count as "the left side of the face". What gives a hand away is not
//     its colour but its BRIGHTNESS compared with the rest of the face
//     (it is nearer the lamp, or shades the skin, or pushes the face mesh
//     about). So each region's brightness, relative to the whole face
//     (which cancels the camera's exposure changes), is compared with how
//     that region usually looks. If it differs by 8% or more for half a
//     second, the region is marked "changed": its evidence starts again
//     from nothing, it is drawn only by what is measured there NOW (an ice
//     pack, with no pulse, stays blank; a hand slowly shows the hand's
//     pulse), and it is left out of the face's numbers. When it looks like
//     itself again, the same happens in reverse. If it stays different
//     for 30 s, the new look is accepted as how that region looks now
//     (people do shift, and lights change).
//
// Things that would fool it are left out as they happen: a region whose
// colour jumps (moved, covered, talking) is not drawn and not learned from
// until it's calm again, and most of what was learned about it before is
// dropped; a jump in the reference itself pauses everything. And a region
// with little evidence yet is faded in as its evidence builds (~5 s).
//
// Known limit: a region that lies inside a patch shares that patch's camera
// noise, which adds a little to its strength (a few percent).

import { FS, RegionMagnifier, measured } from "./magnify.js";

export const DEFAULT_GAIN = 200; // chosen by eye; a typical beat of 0.15% reaches the 45% cap at its peak
const FIRST_LOOK_TAU_S = 4; // before the first heartbeat is found, evidence is kept only this long (see update())
const STRENGTH_TAU_S = 15; // strengths forget old evidence over about this long
const BELIEVE_WITHIN = 0.5; // a region's own strength is half believed when its +/- is this big
const KNOWN_BELOW = 0.5; // a region counts as "known" when its +/- is below this
const MIN_FRESH_SAMPLES = 5; // less evidence than this: no +/- can be given
const CENTRE_MIN_REGIONS = 10; // known regions needed to say what the face's typical strength is
const CENTRE_TAU_S = 3;
const NOISE_TAU_S = 10; // each region's usual signal size is followed this slowly
const REGION_JUMP_TIMES = 5; // a region is "disturbed" at 5x its usual signal size (and never below DISTURBED)
const DISTURBED = 0.01; // a blood signal beyond 1% is not a pulse (a real one is ~0.15%): something moved
const REF_JUMP_TIMES = 4; // the reference counts as jumping at 4x the usual size of a beat...
const REF_JUMP_FLOOR = 0.002; // ...but never below 0.2% (a strong pulse must not trip it)
const HOLD_FRAMES = 30; // stay cautious for 1 s after a jump (the filter rings that long)
const KEEP_AFTER_DISTURBANCE = 0.25; // how much old evidence a region keeps once it has been disturbed
const FORGET_AFTER_MISSING = 150; // 5 s without a face: forget everything learned
const AMP_TAU_S = 5;
const MAX_STRENGTH = 3;
const FULL_EVIDENCE_SAMPLES = 25; // a region is drawn at full only once it has this many fresh samples (~5 s)
// "Is it still the face?" (brightness is compared as a ratio, so these work on its logarithm)
const LOOK_CHANGED = Math.log(1.08); // 8% brighter or darker than usual, relative to the rest of the face...
const LOOK_NOISE_TIMES = 6; // ...or 6x the region's own usual wobble, whichever is more
const LOOK_FAST_TAU_S = 0.3; // how the region looks right now: a 0.3 s average
const LOOK_USUAL_TAU_S = 20; // how it usually looks: followed over 20 s (slow drift is not a change)
const LOOK_SETTLE_TAU_S = 2; // ...but followed fast at the start, while you settle into position
const LOOK_CONFIRM_FRAMES = 15; // different for 0.5 s before it counts (a nod or a blink of shadow doesn't)
const LOOK_ACCEPT_FRAMES = 30 * FS; // different for 30 s: accept it as how the region looks now
// Filtered noise changes slowly: neighbouring frames are nearly the same
// value, so they don't count as separate measurements. About every 6th
// frame is a fresh one (30 fps / twice the filter's ~2.5 Hz width). Used
// only for the "+/-" of a strength; tests/test_pulseface.py checks it
// against the scatter actually seen.
const FRAMES_PER_FRESH_SAMPLE = 6;

/** The middle of up to three numbers (the mean of two). */
function middle(v) {
  if (v.length === 1) return v[0];
  if (v.length === 2) return (v[0] + v[1]) / 2;
  const s = [...v].sort((a, b) => a - b);
  return s[(s.length - 1) >> 1];
}

// ---------------------------------------------------------------------------
// 2. Is the reference a heartbeat?

const CHECK_SECONDS = 10; // judge the last 10 s once there is that much...
const FIRST_CHECK_SECONDS = 4; // ...but start judging after 4 s
const BEATS_NEEDED = 4; // a heart rate is only considered once the stretch holds 4 of its beats
const CHECK_EVERY = 15; // re-check twice a second
const MIN_LAG = Math.round(FS * (60 / 180)); // one beat at 180 BPM, in frames
const MAX_LAG = Math.round(FS * (60 / 42)); // one beat at 42 BPM
export const CLEAR_ABOVE = 0.4; // "repeats itself" score needed to start showing (with the full 10 s)
export const UNCLEAR_BELOW = 0.2; // ... and the score below which we stop again
// How much stricter with only 4 s to go on. Measured with tests/calib_beatcheck.mjs
// (300 runs): camera noise alone reaches 0.50 on 4-6 s stretches and 0.41 on
// 7-10 s; a normal pulse scores about 0.75 at every length.
const SHORT_STRETCH_EXTRA = 0.3;

/**
 * The score needed to start showing, given how many frames there are to
 * judge. A short stretch of noise matches itself by luck far more often
 * than a long one (fewer beats to compare), so the bar starts high and
 * comes down to CLEAR_ABOVE as the stretch grows to 10 s. A clear pulse
 * passes the high bar within a few seconds; a faint one simply waits for
 * the longer stretch, as before. (tests/test_pulseface.py checks that
 * camera noise alone doesn't pass at any length.)
 */
export function clearAbove(frames) {
  const full = CHECK_SECONDS * FS;
  const first = FIRST_CHECK_SECONDS * FS;
  const short = Math.max(0, Math.min(1, (full - frames) / (full - first))); // 1 at 4 s ... 0 at 10 s
  return CLEAR_ABOVE + SHORT_STRETCH_EXTRA * short;
}

export class BeatCheck {
  constructor() {
    this.reset();
  }

  reset() {
    this.buf = new Float32Array(CHECK_SECONDS * FS);
    this.filled = 0;
    this.at = 0;
    this.sinceCheck = 0;
    this.score = 0;
    this.clear = false;
    this.beatFrames = 0;
    this.judged = 0; // how many frames the last check had to go on
  }

  /** How alike the signal and a copy of itself `lag` frames later are: 1 = identical, 0 = unrelated. */
  alike(sig, lag) {
    let ab = 0, aa = 0, bb = 0;
    for (let i = lag; i < sig.length; i++) {
      ab += sig[i] * sig[i - lag];
      aa += sig[i] * sig[i];
      bb += sig[i - lag] * sig[i - lag];
    }
    return aa > 0 && bb > 0 ? ab / Math.sqrt(aa * bb) : 0;
  }

  /** Feed one reference value (or null for a frame to skip). Returns true while a steady beat is present. */
  push(ref) {
    if (ref === null) return this.clear;
    this.buf[this.at] = ref;
    this.at = (this.at + 1) % this.buf.length;
    this.filled = Math.min(this.filled + 1, this.buf.length);
    if (++this.sinceCheck < CHECK_EVERY || this.filled < FIRST_CHECK_SECONDS * FS) return this.clear;
    this.sinceCheck = 0;
    // What we have of the last 10 s, in time order.
    const sig = new Float32Array(this.filled);
    const start = this.at - this.filled + this.buf.length;
    for (let i = 0; i < sig.length; i++) sig[i] = this.buf[(start + i) % this.buf.length];
    // Which shift makes it match itself best? That shift is one beat.
    // (Only shifts that leave several beats to compare: a slow heart needs
    // a longer stretch before it can be judged.)
    const maxLag = Math.min(MAX_LAG, Math.floor(sig.length / BEATS_NEEDED));
    let best = -1;
    let bestLag = 0;
    for (let lag = MIN_LAG; lag <= maxLag; lag++) {
      const a = this.alike(sig, lag);
      if (a > best) {
        best = a;
        bestLag = lag;
      }
    }
    // A real pulse also matches itself two beats later (allow the heart
    // rate to have drifted a little); filtered noise has forgotten by then.
    let twoBeats = -1;
    for (let lag = 2 * bestLag - 3; lag <= 2 * bestLag + 3; lag++) twoBeats = Math.max(twoBeats, this.alike(sig, lag));
    this.score = Math.min(best, twoBeats);
    this.beatFrames = bestLag;
    this.judged = sig.length;
    if (this.score > clearAbove(sig.length)) this.clear = true;
    else if (this.score < UNCLEAR_BELOW) this.clear = false;
    return this.clear;
  }
}

// ---------------------------------------------------------------------------
// 1, 3, 4. Reference, strengths, what to draw.

export class PulseFace {
  /** neighbours (optional, from regionNeighbours()): for each region, the regions that touch it. */
  constructor(nPatches, nRegions, neighbours = null) {
    this.nP = nPatches;
    this.nR = nRegions;
    this.neighbours = neighbours;
    this.patchSignal = new RegionMagnifier(nPatches);
    this.regionSignal = new RegionMagnifier(nRegions);
    this.beat = new BeatCheck();
    this.absent = 0;
    this.forget();
  }

  /** Drop everything learned (the face was away too long to trust it). */
  forget() {
    const n = this.nR;
    // Running, slowly forgetting sums per region ("r" = reference, "x" = the region's signal).
    this.sxr = new Float64Array(n);
    this.srr = new Float64Array(n);
    this.sxx = new Float64Array(n);
    this.w1 = new Float64Array(n); // sum of the weights: how much evidence there is
    this.w2 = new Float64Array(n); // sum of the squared weights (for the "+/-")
    this.noise2 = new Float64Array(n).fill((DISTURBED / REGION_JUMP_TIMES) ** 2); // usual signal size, squared
    this.centre = 1; // the face's typical strength
    this.hold = new Uint16Array(n);
    this.refPower = 0;
    this.refWeight = 0;
    this.refHold = 0;
    this.steady = 0; // 0..1: 0 = show nothing (moving, or no heartbeat found), 1 = show fully
    this.beat.reset();
    // "Is it still the face?": each region's brightness relative to the whole face (as a logarithm).
    this.lookUsual = new Float64Array(n).fill(NaN); // how it usually looks (NaN = not seen yet)
    this.lookOff = new Float64Array(n); // how far from usual it looks right now
    this.lookWobble2 = new Float64Array(n).fill((LOOK_CHANGED / LOOK_NOISE_TIMES) ** 2); // its usual wobble, squared
    this.changed = new Uint8Array(n); // 1 = doesn't look like the face that was learned
    this.changedFor = new Uint16Array(n); // frames since it was marked changed
    this.offFor = new Uint16Array(n); // frames it has looked different (before being marked)
    this.backFor = new Uint16Array(n); // frames it has looked like itself again (before being unmarked)
    this.everClear = false; // has a heartbeat been found since the last forget()?
  }

  /** Region i now shows something else (or the face again): what was measured there no longer applies. */
  dropEvidence(i) {
    this.sxr[i] = this.srr[i] = this.sxx[i] = this.w1[i] = this.w2[i] = 0;
  }

  /**
   * 5. "Is it still the face?" Updates this.changed from this frame's
   * region brightness. settling = true while you're still getting into
   * position (before the first heartbeat is found, or just after the face
   * came back): then "usual" simply follows what is seen and nothing is marked.
   */
  watchLook(regionStats, settling) {
    const n = this.nR;
    const look = new Float64Array(n);
    const seen = new Uint8Array(n);
    const offs = [];
    for (let i = 0; i < n; i++) {
      const s = regionStats[i];
      if (!measured(s)) continue;
      seen[i] = 1;
      look[i] = Math.log((s.r + s.g + s.b) / 3);
      if (!Number.isNaN(this.lookUsual[i]) && !this.changed[i]) offs.push(look[i] - this.lookUsual[i]);
    }
    // The whole face got brighter or darker by this much (the middle region's
    // change): the camera's exposure or the room's light, not a covering.
    const whole = offs.length ? middle(offs) : 0;
    const fast = 1 - Math.exp(-1 / (FS * LOOK_FAST_TAU_S));
    const slow = 1 - Math.exp(-1 / (FS * LOOK_USUAL_TAU_S));
    const settle = 1 - Math.exp(-1 / (FS * LOOK_SETTLE_TAU_S));
    const limit = new Float64Array(n);
    const far = new Uint8Array(n); // clearly different right now
    for (let i = 0; i < n; i++) {
      if (!seen[i]) continue;
      if (Number.isNaN(this.lookUsual[i])) this.lookUsual[i] = look[i] - whole; // first sight: this is "usual"
      if (settling) {
        this.lookUsual[i] += settle * (look[i] - whole - this.lookUsual[i]);
        this.lookOff[i] = 0;
        this.changed[i] = this.offFor[i] = this.backFor[i] = this.changedFor[i] = 0;
        continue;
      }
      this.lookOff[i] += fast * (look[i] - whole - this.lookUsual[i] - this.lookOff[i]);
      limit[i] = Math.max(LOOK_CHANGED, LOOK_NOISE_TIMES * Math.sqrt(this.lookWobble2[i]));
      far[i] = Math.abs(this.lookOff[i]) > limit[i] ? 1 : 0;
    }
    if (settling) return;
    for (let i = 0; i < n; i++) {
      if (!seen[i]) continue;
      const off = Math.abs(this.lookOff[i]);
      // A covering is one connected thing: next to a clearly changed region, half the difference is enough.
      const different = far[i] || (off > limit[i] / 2 && !!this.neighbours && this.neighbours[i].some((j) => far[j]));
      if (!this.changed[i]) {
        if (different) {
          if (++this.offFor[i] >= LOOK_CONFIRM_FRAMES) {
            this.changed[i] = 1;
            this.changedFor[i] = this.backFor[i] = 0;
            this.dropEvidence(i);
          }
        } else {
          this.offFor[i] = 0;
          // Looks like itself: keep following its usual look and its usual wobble.
          this.lookUsual[i] += slow * (look[i] - whole - this.lookUsual[i]);
          this.lookWobble2[i] += slow * (Math.min(off * off, 9 * this.lookWobble2[i]) - this.lookWobble2[i]);
        }
      } else if (off < limit[i] / 3 && ++this.backFor[i] >= LOOK_CONFIRM_FRAMES) {
        this.changed[i] = this.offFor[i] = 0; // it looks like itself again
        this.dropEvidence(i);
      } else {
        if (off >= limit[i] / 3) this.backFor[i] = 0;
        if (++this.changedFor[i] > LOOK_ACCEPT_FRAMES) {
          // Different for 30 s: this is how the region looks now. What was
          // measured there in the meantime stays.
          this.lookUsual[i] = look[i] - whole;
          this.lookOff[i] = 0;
          this.changed[i] = this.offFor[i] = 0;
        }
      }
    }
  }

  /**
   * One frame. patchStats / regionStats: this frame's averages ([{r, g, b,
   * count}]), or null without a face. Returns null while settling or
   * without a face; otherwise
   *   { ref, amp, calm (no jump just now), clear (a steady heartbeat is
   *     there), score, steady (0..1: how much is shown), skin: [r, g, b],
   *     levels[i]:    what to draw for region i (a fraction: x gain = opacity),
   *     strengths[i]: how strongly region i pulses (1 = like the patches),
   *     own[i], errors[i], known[i]: region i's own measured strength, its
   *       rough +/- (one standard deviation), and whether it can be trusted
   *       (1) or is too unsure / disturbed / changed right now (0),
   *     changed[i]: 1 = region i doesn't look like the face that was learned
   *       (covered? see 5. above); changedCount: how many such regions,
   *     centre: the face's typical strength }
   */
  update(patchStats, regionStats) {
    const present =
      Array.isArray(patchStats) && patchStats.length === this.nP &&
      Array.isArray(regionStats) && regionStats.length === this.nR;
    const p = this.patchSignal.update(present ? patchStats : null);
    const x = this.regionSignal.update(present ? regionStats : null);
    if (!present) {
      // Once, at the moment the face has been away too long: not again on every frame after
      // that (forget() makes a dozen new arrays, and there is nothing left to forget).
      if (++this.absent === FORGET_AFTER_MISSING + 1) this.forget();
      return null;
    }
    this.absent = 0;
    this.watchLook(regionStats, !p || !x || !this.everClear);
    if (!p || !x) return null; // the filters are still settling

    // 1. The beat: the middle of the patches that were measured this frame.
    const values = [];
    const skin = [0, 0, 0];
    for (let k = 0; k < this.nP; k++) {
      if (!measured(patchStats[k])) continue;
      values.push(p[k]);
      for (let c = 0; c < 3; c++) skin[c] += this.patchSignal.mean[3 * k + c];
    }
    if (!values.length) return null;
    for (let c = 0; c < 3; c++) skin[c] /= values.length;
    const ref = middle(values);

    // A jump in the reference (the whole head moved): pause for a second.
    // "A jump" = several times bigger than the beats seen so far, or beyond
    // what any pulse could be.
    const usual = this.refWeight > 0 ? Math.sqrt((2 * this.refPower) / this.refWeight) : Infinity;
    if (Math.abs(ref) > Math.min(DISTURBED, Math.max(REF_JUMP_FLOOR, REF_JUMP_TIMES * usual))) this.refHold = HOLD_FRAMES;
    else if (this.refHold > 0) this.refHold--;
    const calm = this.refHold === 0;

    // 2. Is it a heartbeat? (Frames from a jump are skipped.)
    const clear = this.beat.push(calm ? ref : null);
    if (clear) this.everClear = true;
    const show = calm && clear;
    // A jump blanks the picture at once; it fades back in over half a second.
    this.steady = !calm ? 0 : Math.max(0, Math.min(1, this.steady + (clear ? 1 / 15 : -1 / 3)));

    // The size of the beat (its peak), from the average of ref squared.
    const decayAmp = Math.exp(-1 / (FS * AMP_TAU_S));
    if (calm) {
      this.refPower = decayAmp * this.refPower + ref * ref;
      this.refWeight = decayAmp * this.refWeight + 1;
    }
    const amp = this.refWeight > 0 ? Math.sqrt((2 * this.refPower) / this.refWeight) : 0;

    // 3. Strengths, and 4. what to draw.
    // Strengths are learned while a heartbeat is showing. The exception is
    // the very start: the beat check needs a few seconds before it can say
    // "yes, a heartbeat", and those seconds are the very ones it said yes
    // about. So until the first yes we already collect (remembering only
    // the last ~4 s, in case the wait was long and full of noise), and the
    // flush can start at nearly full evidence instead of fading in from
    // nothing over another 5 s.
    const firstLook = !this.everClear && calm;
    const decay = Math.exp(-1 / (FS * (this.everClear ? STRENGTH_TAU_S : FIRST_LOOK_TAU_S)));
    const n = this.nR;
    const out = {
      ref, amp, calm, clear, score: this.beat.score, steady: this.steady, skin,
      levels: new Float32Array(n), strengths: new Float32Array(n),
      own: new Float32Array(n), errors: new Float32Array(n), known: new Float32Array(n),
      changed: Float32Array.from(this.changed), changedCount: this.changed.reduce((sum, c) => sum + c, 0),
    };
    const fade = new Float32Array(n);
    const flush = Math.max(0, ref + amp) * this.steady; // 0 at the low point of a beat, 2 x amp at the high point
    const noiseRate = 1 - Math.exp(-1 / (FS * NOISE_TAU_S));
    const quiet = new Uint8Array(n);
    const sure = []; // the own strengths of the regions we can trust right now
    for (let i = 0; i < n; i++) {
      if (measured(regionStats[i])) {
        // "A jump" for a region: beyond what any pulse could be AND well
        // beyond this region's own usual noise (a small region is noisy all
        // the time; that alone must not count as being disturbed).
        const limit = Math.max(DISTURBED, REGION_JUMP_TIMES * Math.sqrt(this.noise2[i]));
        // The usual size of its signal, followed slowly; a single huge value counts only as a big one.
        this.noise2[i] += noiseRate * (Math.min(x[i] * x[i], 9 * this.noise2[i]) - this.noise2[i]);
        if (Math.abs(x[i]) > limit) {
          if (this.hold[i] === 0) {
            // Newly disturbed: whatever is there now may no longer be the
            // same skin (or skin at all). Keep only a quarter of the old evidence.
            this.sxr[i] *= KEEP_AFTER_DISTURBANCE;
            this.srr[i] *= KEEP_AFTER_DISTURBANCE;
            this.sxx[i] *= KEEP_AFTER_DISTURBANCE;
            this.w1[i] *= KEEP_AFTER_DISTURBANCE;
            this.w2[i] *= KEEP_AFTER_DISTURBANCE * KEEP_AFTER_DISTURBANCE;
          }
          this.hold[i] = HOLD_FRAMES;
        } else if (this.hold[i] > 0) this.hold[i]--;
        if ((show || firstLook) && this.hold[i] === 0) {
          this.sxr[i] = decay * this.sxr[i] + x[i] * ref;
          this.srr[i] = decay * this.srr[i] + ref * ref;
          this.sxx[i] = decay * this.sxx[i] + x[i] * x[i];
          this.w1[i] = decay * this.w1[i] + 1;
          this.w2[i] = decay * decay * this.w2[i] + 1;
        }
      }
      quiet[i] = this.hold[i] === 0 ? 1 : 0;
      const own = this.srr[i] > 0 ? this.sxr[i] / this.srr[i] : 1;
      out.own[i] = own;
      // The +/-: the part of the region's signal the reference doesn't
      // explain is noise; more evidence (counted in fresh samples) shrinks
      // it. With hardly any evidence there is no honest +/- at all.
      const fresh = this.w2[i] > 0 ? (this.w1[i] * this.w1[i]) / this.w2[i] / FRAMES_PER_FRESH_SAMPLE : 0;
      out.errors[i] = fresh >= MIN_FRESH_SAMPLES
        ? Math.sqrt(Math.max(0, this.sxx[i] / this.srr[i] - own * own) / (fresh - 1))
        : Infinity;
      fade[i] = Math.min(1, fresh / FULL_EVIDENCE_SAMPLES);
      out.known[i] = quiet[i] && !this.changed[i] && out.errors[i] < KNOWN_BELOW ? 1 : 0;
      if (out.known[i]) sure.push(own);
    }
    // The face's typical strength: the middle one of the trusted regions,
    // followed gently. (Starts at 1 = "like the patches".)
    if (sure.length >= CENTRE_MIN_REGIONS) {
      sure.sort((a, b) => a - b);
      const typical = Math.max(0, Math.min(MAX_STRENGTH, sure[sure.length >> 1]));
      this.centre += (1 - Math.exp(-1 / (FS * CENTRE_TAU_S))) * (typical - this.centre);
    }
    out.centre = this.centre;
    for (let i = 0; i < n; i++) {
      // How far to believe a region's own number: fully if its +/- is small,
      // hardly at all if its +/- is large. An unsure region is drawn like
      // the rest of the face instead of as a random blotch; a region is
      // only drawn weaker (or stronger) when its own measurement says so
      // clearly. A "changed" region (a hand, an ice pack: not the face
      // that was learned) gets no such benefit of the doubt: it leans on
      // "no pulse" until its own measurement says otherwise.
      const e = out.errors[i];
      const belief = Number.isFinite(e) ? (BELIEVE_WITHIN * BELIEVE_WITHIN) / (BELIEVE_WITHIN * BELIEVE_WITHIN + e * e) : 0;
      const own = Math.max(0, Math.min(MAX_STRENGTH, out.own[i]));
      const guess = this.changed[i] ? 0 : this.centre;
      out.strengths[i] = guess + belief * (own - guess);
      // ...and whatever it is, it fades in as its evidence builds.
      out.levels[i] = quiet[i] ? out.strengths[i] * fade[i] * flush : 0;
    }
    return out;
  }
}

/**
 * Typical strength of the subject's right and left side, with a rough +/-
 * (regions: [{side: "right" | "left"}], as in regions.json): the MIDDLE one
 * of the side's trusted regions, so a few odd regions (shine, a moving
 * edge) can't pull it. A side with fewer than `minRegions` trusted regions
 * gives null. In a mirror view, "right" is the side you see on the right.
 */
export function sideStrengths(view, regions, minRegions = 8) {
  const result = {};
  for (const side of ["right", "left"]) {
    const own = [];
    let variance = 0;
    regions.forEach((region, i) => {
      if (region.side !== side || !view.known[i]) return;
      own.push(view.own[i]);
      variance += view.errors[i] * view.errors[i];
    });
    const count = own.length;
    if (count < minRegions) {
      result[side] = null;
      continue;
    }
    own.sort((a, b) => a - b);
    const middle = count % 2 ? own[count >> 1] : (own[count / 2 - 1] + own[count / 2]) / 2;
    // The +/- of an average of `count` numbers, x 1.25 because a middle value is a little less steady than an average.
    result[side] = { strength: middle, error: (1.25 * Math.sqrt(variance)) / count, regions: count };
  }
  return result;
}

// ---------------------------------------------------------------------------
// The face as a mesh, so the flush blends smoothly from region to region.

export const RIM = 0.5; // the flush at the rim of the skin area, relative to inside

/** For each region, the regions that share a mesh corner with it. */
export function regionNeighbours(regions) {
  const at = new Map(); // landmark number -> regions using it
  regions.forEach((region, r) => {
    for (const lm of region.triangles.flat()) {
      if (!at.has(lm)) at.set(lm, new Set());
      at.get(lm).add(r);
    }
  });
  return regions.map((region, r) => {
    const touching = new Set();
    for (const lm of region.triangles.flat()) for (const other of at.get(lm)) if (other !== r) touching.add(other);
    return [...touching];
  });
}

/**
 * regions: [{triangles: [[a, b, c], ...]}] (corners are landmark numbers).
 * Returns
 *   landmarks:   the landmark number of each mesh corner ("vertex"),
 *   indices:     three vertex positions per triangle (for WebGL),
 *   regionsAt:   for each vertex, the regions that touch it,
 *   feather:     for each vertex, RIM on the rim of the skin area (so the
 *                flush is weaker toward eyes, lips, hairline) and 1 inside.
 *                The page also blurs the layer a little (CSS), which turns
 *                the remaining step at the rim into a soft edge.
 */
export function buildMesh(regions) {
  const position = new Map(); // landmark number -> vertex position
  const landmarks = [];
  const regionsAt = [];
  const indices = [];
  const edgeCount = new Map();
  regions.forEach((region, r) => {
    for (const tri of region.triangles) {
      const v = tri.map((lm) => {
        if (!position.has(lm)) {
          position.set(lm, landmarks.length);
          landmarks.push(lm);
          regionsAt.push([]);
        }
        const at = position.get(lm);
        if (!regionsAt[at].includes(r)) regionsAt[at].push(r);
        return at;
      });
      indices.push(...v);
      for (const [a, b] of [[v[0], v[1]], [v[1], v[2]], [v[2], v[0]]]) {
        const key = a < b ? `${a},${b}` : `${b},${a}`;
        edgeCount.set(key, (edgeCount.get(key) ?? 0) + 1);
      }
    }
  });
  // An edge with a triangle on one side only is on the rim.
  const feather = new Float32Array(landmarks.length).fill(1);
  for (const [key, count] of edgeCount) {
    if (count === 1) for (const v of key.split(",")) feather[Number(v)] = RIM;
  }
  return { landmarks, indices: Uint16Array.from(indices), regionsAt, feather };
}

/** Each vertex's opacity: gain x the average level of the regions around it, feathered, capped. */
export function vertexOpacity(mesh, levels, gain, maxOpacity = 0.45, out = new Float32Array(mesh.landmarks.length)) {
  for (let v = 0; v < out.length; v++) {
    let sum = 0;
    for (const r of mesh.regionsAt[v]) sum += levels[r];
    out[v] = Math.min(maxOpacity, (gain * mesh.feather[v] * sum) / mesh.regionsAt[v].length);
  }
  return out;
}

// ---------------------------------------------------------------------------
// The colour of the flush.

const GAMMA = 2.2; // screen value (0..1) -> amount of light: light = value ^ 2.2
const DESIGN_OPACITY = 0.15; // the tint is balanced exactly at this opacity (the middle of a beat)
const TINT_KEEPS = 0.2; // the tint has this share of the skin's green and blue

/**
 * The colour to blend over the skin: [r, g, b], 0..255, for skin of the given
 * average colour.
 *
 * Why not simply blood red? The phone's screen shines on the face it is
 * measuring. A red flush that swells with every beat makes the screen's
 * light a touch redder with every beat, the camera sees that on the skin,
 * the measurement grows, the flush grows...: a loop that can fake or
 * inflate a pulse, worst in a dim room. The measurement is
 * (red + blue) / 2 - green, so the way out is a flush that changes the
 * screen's light equally in "(red + blue) / 2" and in "green": the camera
 * then sees it as a mere change of brightness, which the measurement
 * already ignores. Within that rule the colour is chosen to look RED (the
 * first version took out blue most, which
 * read as orange): green and blue are cut by the same share, which moves
 * skin straight toward red, and red is lowered by the amount that keeps
 * the balance. The price of the balance is that the flush is a deeper,
 * darker red rather than a bright one.
 * (Exact only if the room's light and the screen's white are the same
 * colour, so: mostly cancelled, not perfectly. Good room light still matters.)
 */
export function balancedTint(skin) {
  const light = (v) => Math.pow(Math.max(0, Math.min(255, v)) / 255, GAMMA);
  const value = (l) => 255 * Math.pow(Math.max(0, l), 1 / GAMMA);
  const [r, g, b] = skin;
  const a = DESIGN_OPACITY;
  const tintG = TINT_KEEPS * g; // green and blue cut alike: toward red, not toward orange
  const tintB = TINT_KEEPS * b;
  // Light lost in green and blue when the tint is blended in at opacity a...
  const lostG = light(g) - light((1 - a) * g + a * tintG);
  const lostB = light(b) - light((1 - a) * b + a * tintB);
  // ...and the red that balances it: lostR + lostB = 2 x lostG.
  const lostR = 2 * lostG - lostB;
  const shownR = value(light(r) - lostR);
  const tintR = (shownR - (1 - a) * r) / a;
  return [Math.max(0, Math.min(255, tintR)), tintG, tintB];
}
