// The phone's new panel: from the estimate to the split
// numeral, the three flag windows (pc, face, data), and the wander window's trace.
// No browser. Run by tests/test_ui.py; one line per check, exits 1 on the first failure.
import assert from "node:assert/strict";
import { AimMeter, STEADY_BELOW, WANDER_HALF } from "../web/phone/aim.js";
import { estimateForPhone } from "../web/engine/live.js";
import { splitNumeral } from "../web/ui/numeral.js";
import { ESTIMATE_OLD_AFTER_S, PHONE_STILL_BELOW, SMALL_FACE_PX, numeralFromEstimate, phoneFlagsFrom } from "../web/ui/reading.js";

let passed = 0;
function check(name, fn) {
  try {
    fn();
  } catch (err) {
    console.error(`FAIL ${name}\n${err.stack}`);
    process.exit(1);
  }
  passed++;
  console.log(`ok ${name}`);
}

// ---- the estimate message -> the numeral ------------------------------------------------------------

const result = (shown, faceBpm = 72, more = {}) => ({ status: "ok", valid: true, problem: null, series: { face: { bpm: faceBpm, snr_db: 6 } }, shown, ...more });
const followed = (word, bpm, why = null) => ({ bpm, word, why, source: "tracker" });

check("the estimate carries the 10 s reading's own number and whether the rate was followed", () => {
  const e = estimateForPhone(result(followed("likely", 70.4), 74));
  assert.deepEqual([e.bpm, e.reading, e.source, e.clarity], [70.4, 74, "tracker", "likely"]);
  const jumped = estimateForPhone(result(followed("best guess", 70, "the light jumped"), 91, { valid: false, problem: "jump" }));
  assert.deepEqual([jumped.bpm, jumped.reading, jumped.source], [70, null, "tracker"]); // that window was not usable
  const none = estimateForPhone({ status: "ok", valid: false, problem: "face_lost", series: { face: { bpm: null } }, shown: { bpm: null, word: null, why: "face_lost", source: null } });
  assert.deepEqual([none.bpm, none.reading, none.source], [null, null, null]);
});

check("the phone's numeral follows the same rules as the desktop's", () => {
  // followed and confirmed by the 10 s reading: clear, the halves meet
  const clear = numeralFromEstimate(estimateForPhone(result(followed("clear", 72), 72)));
  assert.deepEqual([clear.has, clear.state, clear.bpm, clear.reading], [true, "clear", 72, 72]);
  assert.equal(splitNumeral(clear).fused, true);
  // followed, the 10 s reading 6 away: the lower half sits shifted
  const likely = numeralFromEstimate(estimateForPhone(result(followed("likely", 72), 78)));
  assert.equal(likely.state, "likely");
  assert.ok(splitNumeral(likely).shift !== 0 && !splitNumeral(likely).fused);
  // a best guess says its doubt
  const guess = numeralFromEstimate(estimateForPhone(result(followed("best guess", 70, "it has not settled"), 70)));
  assert.deepEqual([guess.state, guess.why], ["best guess", "it has not settled"]);
});

check("collecting, no estimate, and a face lost draw no digits", () => {
  const first = numeralFromEstimate({ type: "estimate", status: "warming_up", seconds: 4, needed: 12, bpm: null, clarity: null });
  assert.deepEqual([first.has, first.state, first.collected], [false, "collecting", { seconds: 4, needed: 12 }]);
  assert.deepEqual([numeralFromEstimate(null).has, numeralFromEstimate(null).state], [false, "collecting"]);
  const lost = numeralFromEstimate({ type: "estimate", status: "ok", bpm: null, clarity: null, problem: "face_lost", reading: null, source: null });
  assert.deepEqual([lost.has, lost.state], [false, null]);
  assert.equal(splitNumeral(lost).text, "");
});

check("only a 10 s reading (the page opened with ?regions=0): at most likely, never solid", () => {
  const e = estimateForPhone(result(undefined, 72)); // no tracker: shown() falls back to the window
  assert.equal(e.source, "window");
  const n = numeralFromEstimate(e);
  assert.deepEqual([n.state, n.bpm, n.reading], ["likely", null, 72]);
  assert.equal(splitNumeral(n).fused, false);
});

check("an estimate message from before these fields existed is not drawn as followed", () => {
  const old = { type: "estimate", status: "ok", bpm: 72, clarity: "clear", why: null, problem: null }; // no reading, no source
  assert.equal(numeralFromEstimate(old).has, false);
});

// ---- the flag windows ---------------------------------------------------------------------------------

const steady = { verdict: "steady" };
const fresh = { type: "estimate", status: "ok", bpm: 72, clarity: "likely", source: "tracker", problem: null };
const running = { started: true, link: { mode: "pc", open: true }, estimate: fresh, ageS: 0.5, aim: steady, runningS: 30 };

check("before Start, and while all is well, every window is empty", () => {
  assert.deepEqual(phoneFlagsFrom({ started: false }), { pc: null, face: null, data: null, old: false, note: "" });
  assert.deepEqual(phoneFlagsFrom(running), { pc: null, face: null, data: null, old: false, note: "" });
  assert.equal(phoneFlagsFrom({ ...running, link: { mode: "undecided", open: false } }).pc, null); // still asking for the PC
});

check("the pc window: no PC in reach (kept on the phone), or a PC that stopped answering", () => {
  const kept = phoneFlagsFrom({ ...running, link: { mode: "phone", open: false } });
  assert.equal(kept.pc, "NO PC");
  assert.match(kept.note, /kept on the phone/);
  assert.equal(kept.old, false); // the phone's own estimate goes on
  assert.equal(phoneFlagsFrom({ ...running, link: { mode: "pc", open: false } }).pc, "PC LOST");
});

check("the face window: none, searching far away, lost, shaky", () => {
  assert.equal(phoneFlagsFrom({ ...running, aim: { verdict: "no face" } }).face, "NO FACE");
  const far = phoneFlagsFrom({ ...running, aim: { verdict: "no face" }, searching: true });
  assert.equal(far.face, "SEARCHING");
  assert.match(far.note, /Tap it/);
  assert.equal(phoneFlagsFrom({ ...running, estimate: { ...fresh, bpm: null, problem: "face_lost" } }).face, "FACE LOST");
  const shaky = phoneFlagsFrom({ ...running, aim: { verdict: "shaky" } });
  assert.equal(shaky.face, "SHAKY");
  assert.equal(shaky.old, false);
  assert.equal(phoneFlagsFrom({ ...running, aim: { verdict: "moving" } }).face, null);
});

check("a moving outline is named by its cause: the phone shaking, a small face, the person moving", () => {
  const shaky = { verdict: "shaky", faceWidth: 310 };
  // in a hand, walking (the phone's own sensors say it turns): SHAKY
  assert.equal(phoneFlagsFrom({ ...running, aim: shaky, turn: 18 }).face, "SHAKY");
  // sensors off or not allowed, a face of ordinary size: the meter is believed, as before
  assert.equal(phoneFlagsFrom({ ...running, aim: shaky }).face, "SHAKY");
  // on a tripod at 165 m (a real take: 14 px, 0.09 degrees a second): not the phone
  const far = phoneFlagsFrom({ ...running, aim: { verdict: "shaky", faceWidth: 14 }, turn: 0.09 });
  assert.equal(far.face, "SMALL FACE");
  assert.match(far.note, /small in the picture/);
  // the same without sensors: at that size the meter's "shaky" is the outline's own jitter
  assert.equal(phoneFlagsFrom({ ...running, aim: { verdict: "shaky", faceWidth: 14 } }).face, "SMALL FACE");
  // a small face is said even when the meter calls it steady: few pixels to measure
  assert.equal(phoneFlagsFrom({ ...running, aim: { verdict: "steady", faceWidth: SMALL_FACE_PX - 1 }, turn: 0.1 }).face, "SMALL FACE");
  assert.equal(phoneFlagsFrom({ ...running, aim: { verdict: "steady", faceWidth: SMALL_FACE_PX }, turn: 0.1 }).face, null);
  // a hand-held telephoto: the face small AND the phone turning. The shake comes first
  assert.equal(phoneFlagsFrom({ ...running, aim: { verdict: "shaky", faceWidth: 30 }, turn: 6 }).face, "SHAKY");
  // the phone propped up, a face of ordinary size sliding about: it is the person
  const moving = phoneFlagsFrom({ ...running, aim: shaky, turn: PHONE_STILL_BELOW / 2 });
  assert.equal(moving.face, "FACE MOVING");
  assert.equal(moving.old, false);
});

check("beside a rate the note never says it cannot be measured", () => {
  const shaky = { verdict: "shaky", faceWidth: 310 };
  const none = { ...fresh, bpm: null, clarity: null, source: null };
  for (const [more, word] of [[{ aim: shaky, turn: 18 }, "Shaky picture"], [{ aim: { verdict: "shaky", faceWidth: 14 }, turn: 0.1 }, "small in the picture"],
    [{ aim: shaky, turn: 0.2 }, "moving in the picture"]]) {
    const withRate = phoneFlagsFrom({ ...running, ...more });
    assert.match(withRate.note, new RegExp(word));
    assert.match(withRate.note, /the estimate is less sure\.$/);
    assert.doesNotMatch(withRate.note, /Too shaky|Prop|Zoom in|Keep still/);
    // without a rate on screen it says what to do about it instead
    const without = phoneFlagsFrom({ ...running, ...more, estimate: none });
    assert.doesNotMatch(without.note, /less sure/);
    assert.match(without.note, /Too shaky to measure|Zoom in or move closer|Keep still/);
    // an estimate too old to be on screen as live counts as no rate
    assert.doesNotMatch(phoneFlagsFrom({ ...running, ...more, ageS: 20 }).note, /less sure/);
  }
});

check("the data window: an estimate that stopped coming makes the number old; a jump does not", () => {
  const stopped = phoneFlagsFrom({ ...running, ageS: 9.4 });
  assert.deepEqual([stopped.data, stopped.old, stopped.note], ["NO UPDATE", true, "No new estimate for 9 s."]);
  const never = phoneFlagsFrom({ ...running, estimate: null, ageS: Infinity });
  assert.deepEqual([never.data, never.old], ["NO ESTIMATE", true]);
  // the first seconds after Start: nothing has been worked out yet, and that is not a fault
  assert.equal(phoneFlagsFrom({ ...running, estimate: null, ageS: Infinity, runningS: 2 }).data, null);
  const jump = phoneFlagsFrom({ ...running, estimate: { ...fresh, problem: "jump" } });
  assert.deepEqual([jump.data, jump.old], ["LIGHT JUMPED", false]);
  assert.equal(phoneFlagsFrom({ ...running, estimate: { ...fresh, problem: "gaps" } }).data, "GAPS");
  assert.equal(phoneFlagsFrom({ ...running, estimate: { ...fresh, problem: "no_signal" } }).data, "NO SIGNAL");
  assert.ok(ESTIMATE_OLD_AFTER_S >= 2);
});

check("every flag fits its window; the note is one plain sentence or two", () => {
  const cases = [
    { ...running, link: { mode: "phone" } }, { ...running, link: { mode: "pc", open: false } }, { ...running, aim: { verdict: "no face" } },
    { ...running, aim: { verdict: "no face" }, searching: true }, { ...running, aim: { verdict: "shaky" } }, { ...running, ageS: 125 },
    { ...running, aim: { verdict: "shaky", faceWidth: 14 }, turn: 0.1 }, { ...running, aim: { verdict: "shaky", faceWidth: 300 }, turn: 0.1 },
    { ...running, aim: { verdict: "shaky" }, estimate: null, ageS: Infinity }, { ...running, aim: { verdict: "shaky", faceWidth: 14 }, estimate: null, ageS: Infinity },
    { ...running, aim: { verdict: "shaky", faceWidth: 300 }, turn: 0.1, estimate: null, ageS: Infinity },
    { ...running, estimate: { ...fresh, problem: "jump" } }, { ...running, estimate: { ...fresh, problem: "no_signal" } },
  ];
  for (const c of cases) {
    const f = phoneFlagsFrom(c);
    for (const text of [f.pc, f.face, f.data]) if (text != null) assert.ok(text.length <= 14, `"${text}" is too long for a phone flag window`);
    assert.ok(f.note.length <= 70 && !/[…·]/.test(f.note), f.note);
  }
});

// ---- the wander window ----------------------------------------------------------------------------------

/** A face 300 px wide in a 720 x 1280 picture, its middle at (cx, cy) as fractions of the picture. */
function face(cx, cy = 0.5) {
  const L = new Float32Array(478 * 3);
  for (let i = 0; i < 478; i++) {
    L[3 * i] = cx + ((i % 2 ? 1 : -1) * 100) / 720; // points either side of the middle
    L[3 * i + 1] = cy + ((i % 3) - 1) * 0.1;
  }
  L[3 * 234] = cx - 150 / 720; // the two points by the ears: the face's width
  L[3 * 454] = cx + 150 / 720;
  L[3 * 234 + 1] = L[3 * 454 + 1] = cy;
  return L;
}

check("a still face is a dot in the middle of the wander window, wherever it is in the picture", () => {
  const meter = new AimMeter();
  for (let i = 0; i < 40; i++) meter.update(face(0.31, 0.62), 720, 1280, i * 33.3);
  const trace = meter.wander();
  assert.equal(trace.length, 30); // the last second
  for (const [dx, dy] of trace) assert.ok(Math.abs(dx) < 0.01 && Math.abs(dy) < 0.01);
});

check("a face drifting at the steady limit crosses the window from edge to edge in a second", () => {
  const meter = new AimMeter();
  const step = ((STEADY_BELOW / 100) * 300) / 720; // 0.3% of the face's width a frame, as a fraction of the picture
  for (let i = 0; i < 40; i++) meter.update(face(0.3 + i * step), 720, 1280, i * 33.3);
  const xs = meter.wander().map((p) => p[0]);
  assert.ok(Math.abs(Math.max(...xs) - WANDER_HALF) < 0.4 && Math.abs(Math.min(...xs) + WANDER_HALF) < 0.4, `${Math.min(...xs)} .. ${Math.max(...xs)}`);
  // half that speed stays well inside
  const calm = new AimMeter();
  for (let i = 0; i < 40; i++) calm.update(face(0.3 + (i * step) / 2), 720, 1280, i * 33.3);
  assert.ok(Math.max(...calm.wander().map((p) => Math.abs(p[0]))) < 0.6 * WANDER_HALF);
});

check("no face: no trace, and no box to hang a dimension line on", () => {
  const meter = new AimMeter();
  for (let i = 0; i < 10; i++) meter.update(face(0.4), 720, 1280, i * 33.3);
  assert.ok(meter.box && meter.box.left < 0.4 && meter.box.right > 0.4 && meter.box.bottom > meter.box.top);
  meter.update(null, 720, 1280, 400);
  assert.deepEqual(meter.wander(), []);
  assert.equal(meter.box, null);
});

console.log(`${passed} checks passed`);
