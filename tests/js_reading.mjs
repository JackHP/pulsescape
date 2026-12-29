// Unit tests for web/ui/reading.js: from the server's messages to the numeral, the flags and the note.
// The point of most of them: the screen never looks surer, or more live, than the server said.
// No browser. Run by tests/test_ui.py; one line per check, exits 1 on the first failure.
import assert from "node:assert/strict";
import { splitNumeral } from "../web/ui/numeral.js";
import { SILENT_AFTER_S, clock, clockText, flagsFrom, noteFrom, numeralFrom } from "../web/ui/reading.js";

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

const ok = (shown, faceBpm = 72, more = {}) => ({ type: "results", status: "ok", valid: true, problem: null,
  series: { face: { bpm: faceBpm, snr_db: 6 } }, shown, ...more });
const tracker = (word, bpm = 72, why = null) => ({ source: "tracker", word, bpm, why });
const connected = { type: "status", phone: "connected" };

check("no message yet: collecting, no number", () => {
  assert.deepEqual(numeralFrom(null), { has: false, state: "collecting", bpm: null, reading: null, collected: null, why: null });
});

check("the first seconds: collecting, with how far it has got", () => {
  const n = numeralFrom({ status: "warming_up", seconds: 4.2, needed: 12, shown: { bpm: null, word: null, source: null } });
  assert.equal(n.has, false);
  assert.equal(n.state, "collecting");
  assert.deepEqual(n.collected, { seconds: 4.2, needed: 12 });
});

check("a best guess can come while the 10 s reading is still collecting: its lower half has no number", () => {
  const n = numeralFrom({ status: "warming_up", seconds: 6, needed: 12, shown: tracker("best guess", 70, "it has not settled") });
  assert.equal(n.has, true);
  assert.equal(n.state, "best guess");
  assert.equal(n.bpm, 70);
  assert.equal(n.reading, null);
  assert.equal(splitNumeral(n).lower, "hatched");
});

check("the followed rate and the 10 s reading are passed on as they are", () => {
  for (const word of ["best guess", "likely", "clear"]) {
    const n = numeralFrom(ok(tracker(word, 71.4), 74));
    assert.equal(n.state, word);
    assert.equal(n.bpm, 71.4);
    assert.equal(n.reading, 74);
  }
  assert.equal(numeralFrom(ok(tracker("best guess", 70, "the face moved"))).why, "the face moved");
  assert.equal(numeralFrom(ok(tracker("likely", 70, "left over"))).why, null); // a doubt belongs to a best guess only
});

check("a problem with the 10 s reading blanks its half, not the followed rate", () => {
  const n = numeralFrom(ok(tracker("best guess", 70), 91, { problem: "jump", valid: false }));
  assert.equal(n.has, true);
  assert.equal(n.bpm, 70);
  assert.equal(n.reading, null); // 91 is not shown: that window was not usable
});

check("only a 10 s reading (no followed rate): never more than likely, never solid", () => {
  const clear = numeralFrom(ok({ source: "window", word: "clear", bpm: 72, why: null }));
  assert.deepEqual([clear.has, clear.state, clear.bpm, clear.reading], [true, "likely", null, 72]);
  const drawn = splitNumeral(clear);
  assert.deepEqual(drawn, { text: "72", upper: "hatched", lower: "grey", shift: 0, fused: false });
  for (const word of ["weak", "unclear"]) {
    const n = numeralFrom(ok({ source: "window", word, bpm: 72, why: "more noise than pulse" }));
    assert.equal(n.state, "best guess");
    assert.equal(splitNumeral(n).lower, "outline");
  }
});

check("no rate and not collecting: nothing to draw, and no state claimed", () => {
  const lost = numeralFrom({ status: "ok", valid: false, problem: "face_lost", series: { face: { bpm: null } }, shown: { bpm: null, word: null, source: null } });
  assert.deepEqual([lost.has, lost.state], [false, null]);
  for (const status of ["no_frames", "error"]) assert.deepEqual([numeralFrom({ status }).has, numeralFrom({ status }).state], [false, null]);
  assert.equal(splitNumeral(lost).text, "");
});

check("a word the page does not know is not drawn as a rate from following", () => {
  const n = numeralFrom(ok({ source: "tracker", word: "certain", bpm: 72 }));
  assert.equal(n.has, false);
});

check("the source window says where the data comes from, unless it is a phone, live", () => {
  const src = (status, more = {}) => flagsFrom({ status, results: ok(tracker("clear")), ...more }).source;
  assert.equal(src(connected), null);
  assert.equal(src({ phone: "connected", simulated: true }), "SIMULATOR");
  assert.equal(src({}), "NO PHONE");
  assert.equal(src({ phone: "waiting" }), "NO PHONE");
  assert.equal(src({ phone: "replaying", replay: { position_s: 83 } }), "REPLAY 1:23");
  assert.equal(flagsFrom({ status: { phone: "replaying", replay: { position_s: 0 } }, results: ok(tracker("clear"), 72, { replay: { position_s: 125 } }) }).source, "REPLAY 2:05");
  assert.equal(src({ phone: "replay finished" }), "REPLAY END");
  assert.equal(src({ phone: "replay stopped" }), "REPLAY STOPPED");
  assert.equal(src({ phone: "replay failed" }), "REPLAY FAILED");
  assert.equal(src({ phone: "disconnected" }), "PHONE GONE");
  assert.equal(src({ phone: "server unreachable" }), "NO SERVER");
  assert.equal(src(connected, { demo: true }), "DEMO DATA");
});

check("a source that has stopped makes everything old, and says so in the note", () => {
  for (const phone of ["replay finished", "replay stopped", "replay failed", "disconnected", "server unreachable"]) {
    const f = flagsFrom({ status: { phone }, results: ok(tracker("clear")) });
    assert.equal(f.old, true, phone);
    assert.ok(f.note.length > 0, phone);
    assert.equal(f.face, null); // nothing is arriving: nothing to say about the face or the data
    assert.equal(f.data, null);
  }
  assert.equal(flagsFrom({ status: connected, results: ok(tracker("clear")) }).old, false);
  assert.equal(flagsFrom({ status: { phone: "replaying" }, results: ok(tracker("clear")) }).old, false);
});

check("the face window", () => {
  const lost = flagsFrom({ status: connected, results: { status: "ok", problem: "face_lost", face_lost_s: 4.4 } });
  assert.equal(lost.face, "FACE LOST 4 s");
  assert.equal(lost.old, false); // whether the numeral is old is decided by whether a rate is still there
  assert.equal(flagsFrom({ status: connected, results: { status: "warming_up", face_fraction: 0.2 } }).face, "NO FACE");
  assert.equal(flagsFrom({ status: connected, results: { status: "warming_up", face_fraction: 0.9 } }).face, null);
  assert.equal(flagsFrom({ status: connected, results: ok(tracker("clear")) }).face, null);
});

check("the data window", () => {
  const data = (results, silentS = 0) => flagsFrom({ status: connected, results, silentS });
  assert.equal(data({ status: "no_frames", idle_s: 5.2 }).data, "NO FRAMES 5 s");
  assert.equal(data({ status: "no_frames", idle_s: null }).data, "NO FRAMES");
  assert.equal(data({ status: "no_frames", idle_s: 5.2 }).old, true);
  assert.equal(data({ status: "error" }).data, "SERVER ERROR");
  assert.equal(data(ok(tracker("clear")), SILENT_AFTER_S + 2).data, `NO UPDATE ${SILENT_AFTER_S + 2} s`);
  assert.equal(data(ok(tracker("clear")), SILENT_AFTER_S + 2).old, true);
  assert.equal(data(ok(tracker("clear")), SILENT_AFTER_S - 1).data, null);
  assert.equal(data(null, 99).data, null); // nothing was ever received: that is "no phone", not a silence
  assert.equal(data(ok(tracker("best guess"), 72, { problem: "gaps" })).data, "GAPS");
  assert.equal(data(ok(tracker("best guess"), 72, { problem: "jump" })).data, "LIGHT JUMPED");
  assert.equal(data(ok(tracker("best guess"), 72, { problem: "no_signal" })).data, "NO SIGNAL");
  assert.equal(data(ok(tracker("best guess"), 72, { problem: "jump" })).old, false); // the followed rate carries on
});

check("every flag fits its window, and no sentence runs on", () => {
  const cases = [{}, connected, { phone: "replaying", replay: { position_s: 5999 } }, { phone: "replay finished" }, { phone: "replay stopped" },
    { phone: "replay failed" }, { phone: "disconnected" }, { phone: "server unreachable" }, { phone: "connected", simulated: true }];
  const results = [null, { status: "no_frames", idle_s: 3599 }, { status: "no_frames" }, { status: "error" }, { status: "ok", problem: "face_lost", face_lost_s: 3599 },
    { status: "warming_up", face_fraction: 0 }, ok(tracker("clear"), 72, { problem: "gaps" }), ok(tracker("clear"), 72, { problem: "jump" }), ok(tracker("clear"), 72, { problem: "no_signal" })];
  for (const status of cases) for (const r of results) for (const silentS of [0, 3599]) {
    const f = flagsFrom({ status, results: r, silentS });
    for (const text of [f.source, f.face, f.data]) if (text != null) assert.ok(text.length <= 16, `"${text}" is too long for a flag window`);
    for (const sentence of f.note.split(". ").filter(Boolean)) assert.ok(sentence.split(" ").length <= 10, `"${sentence}" is longer than 10 words`);
    assert.ok(!/[·…]/.test(f.note + (f.source ?? "") + (f.face ?? "") + (f.data ?? "")));
  }
});

check("the one note line: a flag's note, else the doubt behind a best guess", () => {
  assert.equal(noteFrom({ note: "Phone disconnected." }, null, true), "Phone disconnected. Showing the last reading, dimmed.");
  assert.equal(noteFrom({ note: "Phone disconnected." }, null, false), "Phone disconnected."); // nothing was kept: do not say so
  assert.equal(noteFrom({ note: "" }, null, true), "Showing the last reading, dimmed.");
  // with the time the kept reading was last live: the note says which reading it is
  assert.equal(noteFrom({ note: "Phone disconnected." }, null, true, "14:32:05"), "Phone disconnected. Showing the reading of 14:32:05, dimmed.");
  assert.equal(noteFrom({ note: "Face lost." }, null, false, "14:32:05"), "Face lost.");
  assert.equal(clockText(new Date(2026, 11, 2, 9, 5, 7)), "09:05:07");
  assert.equal(noteFrom({ note: "Face not found." }, { state: "best guess", why: "x" }), "Face not found.");
  assert.equal(noteFrom({ note: "" }, { state: "best guess", why: "the rate has not settled yet" }), "Best guess: the rate has not settled yet.");
  assert.equal(noteFrom({ note: "" }, { state: "likely", why: null }), "");
  assert.equal(noteFrom({ note: "" }, null), "");
});

check("the clock", () => {
  assert.equal(clock(0), "0:00");
  assert.equal(clock(83.9), "1:23");
  assert.equal(clock(null), "");
});

console.log(`${passed} checks passed`);
