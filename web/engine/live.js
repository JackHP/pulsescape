// The live heart-rate estimate, computed where the camera is: no PC server needed.
// The JavaScript twin of the server's live path. Keep in step with:
//   pulsescape/pipeline.py     LivePipeline (the patch buffer); compute() is in window.js
//   pulsescape/livebelief.py   LiveBelief (the region buffer, the best guess), add_belief,
//                              clarity, shown: the rule for the one rate on screen
//   pulsescape/hub.py          estimate_for_phone, phone_camera_switch
//
// What happens, a few times a second (update()):
//   1. the 10 s reading from the three patches (window.js): a rate or a reason why not;
//   2. the best guess from the ~84 skin regions: a cleaned pulse trace (clean.js) and a
//      tracker that follows the rate through the last minute (track.js);
//   3. the believability check on both rates (believe.js): blood's colours, all of the face
//      in step, not the face's own movement;
//   4. the rule: the NUMBER is the tracker's rate whenever there is one. The WORD is
//        clear       the 10 s reading stands out of the noise, is believed, and agrees with it
//        likely      the tracker is at least 0.7 sure of its rate
//        best guess  shown anyway, with the main doubt in plain words
//      (pulsescape/livebelief.py has the measurements behind this rule.)
//
// Door rules, as on the server: frames with bad, repeated or out-of-order times are refused,
// and a big jump backwards (the phone's clock restarted) empties the buffers.
//
// Estimates from an experimental setup; nothing here is a medical measurement.
import * as believe from "./believe.js";
import { cleanTrace } from "./clean.js";
import { decodeFrame } from "./protocol.js";
import * as track from "./track.js";
import { compute, FACE } from "./window.js";

export const PATCH_BUFFER_S = 20.0; // the 10 s reading looks at the newest 10 of these
export const REGION_BUFFER_S = 60.0; // how far back the tracker can look
export const CLOCK_RESET_MS = 1000.0;
export const FACE_LOST_S = 1.0; // no rate is shown once the face has been gone this long
export const MIN_MEASURED = 0.5; // a best guess needs at least half of the last 10 s measured
export const LIKELY_FROM = 0.7; // tracker confidence from which its rate is called "likely"
export const AGREE_BPM = 3.0; // the 10 s reading "agrees" with the tracker within this many a minute
export const NOT_SETTLED = "the rate followed over time has not settled yet";
const MAX_PER_SECOND = 120; // a hard cap on the buffers (the camera gives 30 a second)

/** Which way the camera faces ("user" = front, "environment" = rear), from a hello or a camera_switch message. */
export function facingOf(msg) {
  const described = msg?.type === "camera_switch" ? msg?.settings : msg?.camera;
  const facing = described?.facingMode;
  return typeof facing === "string" && facing ? facing : null;
}

/** Does a camera switch show another view? Yes when the facing changed, and when it can't be told. */
export function anotherView(before, after) {
  return before == null || after == null || before !== after;
}

const round = (x, digits) => Number(x.toFixed(digits));

/** The word for the 10 s reading on its own, and why when it is "unclear" (livebelief.clarity). */
export function clarity(snrDb, belief) {
  if (snrDb == null) return [null, null];
  if (snrDb < 0) return ["unclear", "more noise than pulse"];
  if (belief != null && !belief.believed) return ["unclear", belief.reason || "not believable as a pulse"];
  return [snrDb >= 3 ? "clear" : "weak", null];
}

/** The one rate a page shows, the word that goes with it, and the main doubt (livebelief.shown). */
export function shown(result) {
  const face = result.series?.[FACE] ?? {};
  const windowed = result.status === "ok" && result.valid && face.bpm != null;
  let word = null;
  let why = null;
  if (windowed) [word, why] = clarity(face.snr_db, result.belief);
  const guess = result.guess;
  if (guess != null) {
    if (word === "clear" && Math.abs(face.bpm - guess.bpm) <= AGREE_BPM) {
      return { bpm: guess.bpm, word: "clear", why: null, source: "tracker" };
    }
    if (guess.confidence >= LIKELY_FROM) return { bpm: guess.bpm, word: "likely", why: null, source: "tracker" };
    // A best guess: the tracker is not sure. The doubt shown is the check's objection to this
    // rate if it has one, else whichever part of the tracker's sureness is lowest.
    const verdict = guess.belief;
    let doubt = verdict?.believed ? null : verdict?.reason ?? null;
    if (doubt == null) {
      const parts = [[believe.REASONS.motion, guess.sway], [believe.REASONS.coverage, guess.measured], [NOT_SETTLED, guess.settled]];
      doubt = parts.reduce((low, part) => (part[1] < low[1] ? part : low))[0];
    }
    return { bpm: guess.bpm, word: "best guess", why: doubt, source: "tracker" };
  }
  if (windowed && word != null) return { bpm: face.bpm, word, why, source: "window" };
  return { bpm: null, word: null, why: result.problem ?? null, source: null };
}

/** The few numbers the phone page shows while aiming (hub.estimate_for_phone). */
export function estimateForPhone(result) {
  // reading: the 10 s window's own rate when that window is usable; source: "tracker" (bpm was
  // followed over the last minute) or "window". Both are for the split numeral (web/ui/numeral.js).
  const out = { type: "estimate", status: result.status, bpm: null, snr_db: null, clarity: null, why: null, problem: result.problem ?? null,
    reading: null, source: null };
  if (result.status === "warming_up") [out.seconds, out.needed] = [result.seconds, result.needed];
  const face = result.series?.[FACE];
  if (result.status === "ok" && result.valid && !result.problem && face?.bpm != null) out.reading = face.bpm;
  const show = result.shown ?? shown(result);
  if (show.bpm != null) {
    [out.bpm, out.clarity, out.why, out.source] = [show.bpm, show.word, show.why, show.source];
    if (show.source === "window" || show.word === "clear") out.snr_db = result.series?.[FACE]?.snr_db ?? null;
  }
  return out;
}

export class LiveEngine {
  /**
   * patches: how many patches a frame carries (3). regions: [{side, centreY}] in the order of
   * shared/regions.json (side "left"/"right", centreY = the region's height on a standard face).
   */
  constructor({ patches, regions }) {
    this.p = patches;
    this.r = regions.length;
    this.side = regions.map((region) => region.side);
    this.centreY = Float64Array.from(regions, (region) => region.centreY);
    this.aspect = 16 / 9;
    this.stages = {}; // where the last update's time went (see update())
    this.facing = null;
    this._patchFrames = []; // {t, rgb (p*3, NaN when not usable), count, usable}
    this._regionFrames = []; // {t, rgb (r*3, NaN where not measured), count, face, eyes, move, shaped}
    this._lastT = null;
  }

  /** The newest accepted frame's own time (ms on the camera's clock), or null. */
  get lastFrameMs() {
    return this._lastT;
  }

  /** Add one frame message exactly as the phone sends it (ArrayBuffer). False if it was refused. */
  addMessage(data) {
    let frame;
    try {
      frame = decodeFrame(data);
    } catch {
      return false;
    }
    return this.add(frame);
  }

  /** Add one decoded frame (protocol.js decodeFrame). False if refused: bad, repeated or out-of-order time. */
  add(frame) {
    const t = frame.timestampMs;
    if (!Number.isFinite(t)) return false;
    if (this._lastT !== null && t <= this._lastT) {
      if (t < this._lastT - CLOCK_RESET_MS) this.newPicture(); // the clock restarted: old and new times can't be lined up
      else return false; // the same frame again, or out of order
    }
    this._lastT = t;
    this._addPatches(frame, t);
    this._addRegions(frame, t);
    return true;
  }

  _addPatches(frame, t) {
    const p = this.p;
    let usable = frame.faceFound && frame.patchRgb.length === p * 3;
    for (let k = 0; usable && k < p; k++) {
      if (!(frame.patchCount[k] > 0)) usable = false;
      for (let c = 0; c < 3; c++) {
        const v = frame.patchRgb[k * 3 + c];
        if (!Number.isFinite(v) || !(v > 0)) usable = false;
      }
    }
    const rgb = new Float64Array(p * 3).fill(NaN);
    const count = new Float64Array(p);
    if (usable) {
      rgb.set(frame.patchRgb);
      count.set(frame.patchCount);
    }
    const frames = this._patchFrames;
    frames.push({ t, rgb, count, usable });
    while (frames.length > PATCH_BUFFER_S * MAX_PER_SECOND || t - frames[0].t > PATCH_BUFFER_S * 1000) frames.shift();
  }

  _addRegions(frame, t) {
    const r = this.r;
    const points = believe.EYE_POINTS;
    let face = frame.faceFound && frame.nLandmarks > Math.max(...points, 263);
    const eyes = new Float64Array(8).fill(NaN);
    let move = new Float64Array(4).fill(NaN);
    if (face) {
      points.forEach((point, k) => {
        eyes[2 * k] = frame.landmarks[3 * point];
        eyes[2 * k + 1] = frame.landmarks[3 * point + 1];
      });
      move = Float64Array.from(track.faceMovement(frame.landmarks));
      if (!eyes.every(Number.isFinite) || !move.every(Number.isFinite)) { // a broken landmark: treat as no face
        face = false;
        eyes.fill(NaN);
        move.fill(NaN);
      } else if (frame.width && frame.height) {
        this.aspect = frame.height / frame.width;
      }
    }
    const shaped = face && frame.regionRgb.length === r * 3 && frame.regionCount.length === r;
    const rgb = new Float64Array(r * 3).fill(NaN);
    const count = new Float64Array(r);
    if (shaped) {
      for (let k = 0; k < r; k++) {
        // A region counts as measured when it has pixels and a real, positive colour.
        const a = frame.regionRgb[3 * k], b = frame.regionRgb[3 * k + 1], c = frame.regionRgb[3 * k + 2];
        if (frame.regionCount[k] > 0 && Number.isFinite(a + b + c) && a > 0 && b > 0 && c > 0) {
          rgb[3 * k] = a; rgb[3 * k + 1] = b; rgb[3 * k + 2] = c;
          count[k] = frame.regionCount[k];
        }
      }
    }
    const frames = this._regionFrames;
    frames.push({ t, rgb, count, face, eyes, move, shaped });
    while (frames.length > REGION_BUFFER_S * MAX_PER_SECOND || t - frames[0].t > REGION_BUFFER_S * 1000) frames.shift();
  }

  /** The camera was switched to another view (often another face): forget what was learned. */
  newPicture() {
    this._patchFrames = []; // (the last frame's time is kept: the clock goes on)
    this._regionFrames = [];
  }

  /**
   * A message the phone would send to the server about its camera ("hello" at the start,
   * "camera_switch" later). A switch between the front and the rear camera starts afresh; a
   * switch on the same side (another lens or picture size) keeps what was learned.
   */
  cameraMessage(msg) {
    const after = facingOf(msg);
    if (msg?.type === "camera_switch" && anotherView(this.facing, after)) this.newPicture();
    this.facing = after;
  }

  _patchSnapshot() {
    const frames = this._patchFrames;
    const n = frames.length;
    const p = this.p;
    const snap = { n, p, tMs: new Float64Array(n), rgb: new Float64Array(n * p * 3), count: new Float64Array(n * p), usable: new Uint8Array(n) };
    frames.forEach((f, i) => {
      snap.tMs[i] = f.t;
      snap.rgb.set(f.rgb, i * p * 3);
      snap.count.set(f.count, i * p);
      snap.usable[i] = f.usable ? 1 : 0;
    });
    return snap;
  }

  _regionSnapshot() {
    const frames = this._regionFrames;
    const n = frames.length;
    const r = this.r;
    const snap = { n, r, t: new Float64Array(n), rgb: new Float64Array(n * r * 3), count: new Float64Array(n * r), face: new Uint8Array(n),
                   eyes: new Float64Array(n * 8), move: new Float64Array(n * 4), withRegions: 0 };
    frames.forEach((f, i) => {
      snap.t[i] = f.t / 1000.0;
      snap.rgb.set(f.rgb, i * r * 3);
      snap.count.set(f.count, i * r);
      snap.face[i] = f.face ? 1 : 0;
      snap.eyes.set(f.eyes, i * 8);
      snap.move.set(f.move, i * 4);
      if (f.shaped) snap.withRegions++;
    });
    return snap;
  }

  /** Is `bpm` believable on the last 10 s? The verdict (believe.verdict), or null = can't be checked. */
  _judge(snap, bpm) {
    if (!this.r || !snap.withRegions) return null; // a source without skin regions can't be checked
    return this._timed("check", () => {
      const scores = believe.evidence(snap, bpm, { side: this.side, centreY: this.centreY, aspect: this.aspect });
      return believe.verdict(scores, bpm);
    });
  }

  /** Run `work` and add the time it took to this update's stage `stage` (see update()). */
  _timed(stage, work) {
    const started = performance.now();
    try {
      return work();
    } finally {
      this.stages[stage] = (this.stages[stage] ?? 0) + performance.now() - started;
    }
  }

  /** The tracker's rate "now" with its verdict; null when there is nothing to go on (LiveBelief.guess). */
  _guess(snap) {
    const { n, r, t } = snap;
    if (!this.r || !snap.withRegions || n < 2) return null;
    const usable = new Uint8Array(n);
    let lastUsable = -1;
    for (let i = 0; i < n; i++) {
      let measured = 0;
      for (let k = 0; k < r; k++) if (snap.count[i * r + k] > 0) measured++;
      if (snap.face[i] && measured / r >= track.P.minFraction) {
        usable[i] = 1;
        lastUsable = i;
      }
    }
    // No face in the last second: an old rate is never shown as current.
    if (lastUsable < 0 || t[n - 1] - t[lastUsable] > FACE_LOST_S) return null;
    const { trace, weight } = this._timed("trace", () => cleanTrace(t, snap.rgb, snap.count, n, r));
    const found = this._timed("tracker", () => track.follow(t, trace, weight, snap.face, usable, snap.move, this.aspect));
    if (found === null || found.measured < MIN_MEASURED) return null;
    return {
      bpm: round(found.bpm, 1),
      confidence: round(found.confidence, 2),
      settled: round(found.settled, 2), // how much the tracker has made up its mind
      measured: round(found.measured, 2), // share of the last 10 s measured
      sway: round(found.sway, 2), // 1 = the face did not sway at this rate
      belief: this._judge(snap, found.bpm),
    };
  }

  /**
   * Work out everything from the frames so far. Returns the result (the same fields as the
   * server's results message, with "guess", "belief" and "shown"); estimateForPhone() turns
   * it into the phone's line.
   *
   * Afterwards `this.stages` says where the time went, in ms: "buffers" (laying the kept
   * frames out as arrays), "reading" (the 10 s reading), "trace" (the cleaned trace),
   * "tracker" (following the rate), "check" (the believability check, once or twice). It is
   * kept beside the result, not in it, so timing can never change an answer.
   */
  update() {
    this.stages = { buffers: 0, reading: 0, trace: 0, tracker: 0, check: 0 };
    const patches = this._timed("buffers", () => this._patchSnapshot());
    const result = this._timed("reading", () => compute(patches));
    const snap = this._timed("buffers", () => this._regionSnapshot());
    result.belief = null;
    result.guess = this._guess(snap);
    const face = result.series?.[FACE] ?? {};
    if (result.status === "ok" && result.valid && face.bpm != null) result.belief = this._judge(snap, face.bpm);
    result.shown = shown(result);
    return result;
  }
}
