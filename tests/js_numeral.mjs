// Unit tests for the split numeral's rules (web/ui/numeral.js): what is drawn for each state,
// and that the picture can never look surer than the reading is.
// No browser. Run by tests/test_ui.py; one line per check, exits 1 on the first failure.
import assert from "node:assert/strict";
import { MAX_SHIFT, PX_PER_BPM, STATES, formOf, splitNumeral } from "../web/ui/numeral.js";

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

check("the four states are the server's, in order of sureness", () => {
  assert.deepEqual(STATES, ["collecting", "best guess", "likely", "clear"]);
  assert.deepEqual(STATES.map(formOf), ["hatched", "outline", "grey", "solid"]);
  assert.equal(formOf("something new"), "hatched"); // an unknown state is never drawn as sure
});

check("collecting shows no number, whatever number comes with it", () => {
  for (const bpm of [null, 72, NaN]) {
    const d = splitNumeral({ state: "collecting", bpm, reading: 72 });
    assert.deepEqual(d, { text: "", upper: "hatched", lower: "hatched", shift: 0, fused: false });
  }
});

check("a state without a number is drawn as collecting", () => {
  for (const state of ["best guess", "likely", "clear"]) {
    assert.equal(splitNumeral({ state, bpm: null }).text, "");
    assert.equal(splitNumeral({ state, bpm: undefined }).fused, false);
  }
  assert.equal(splitNumeral({ state: "nonsense", bpm: 72 }).text, "");
});

check("only clear is solid and fused", () => {
  const clear = splitNumeral({ state: "clear", bpm: 71.6, reading: 73 });
  assert.deepEqual(clear, { text: "72", upper: "solid", lower: "solid", shift: 0, fused: true });
  for (const state of ["best guess", "likely"]) {
    const d = splitNumeral({ state, bpm: 72, reading: 72 }); // even when the two happen to agree
    assert.equal(d.fused, false);
    assert.notEqual(d.upper, "solid");
    assert.notEqual(d.lower, "solid");
  }
});

check("the lower half moves with the disagreement, to the side the 10 s reading is on", () => {
  assert.equal(splitNumeral({ state: "likely", bpm: 72, reading: 74 }).shift, 2 * PX_PER_BPM);
  assert.equal(splitNumeral({ state: "likely", bpm: 72, reading: 69 }).shift, -3 * PX_PER_BPM);
  assert.equal(splitNumeral({ state: "best guess", bpm: 72, reading: 72 }).shift, 0);
});

check("the shift stops at the cap, and shrinks with the phone's smaller numeral", () => {
  assert.equal(splitNumeral({ state: "best guess", bpm: 60, reading: 120 }).shift, MAX_SHIFT);
  assert.equal(splitNumeral({ state: "best guess", bpm: 120, reading: 60 }).shift, -MAX_SHIFT);
  assert.equal(splitNumeral({ state: "likely", bpm: 72, reading: 74, scale: 0.5 }).shift, PX_PER_BPM);
});

check("without a 10 s reading the lower half is hatched, not shifted", () => {
  for (const reading of [null, undefined, NaN]) {
    const d = splitNumeral({ state: "likely", bpm: 72, reading });
    assert.deepEqual(d, { text: "72", upper: "grey", lower: "hatched", shift: 0, fused: false });
  }
});

check("the digits are whole beats a minute", () => {
  assert.equal(splitNumeral({ state: "likely", bpm: 67.2, reading: 67 }).text, "67");
  assert.equal(splitNumeral({ state: "clear", bpm: 99.5 }).text, "100");
});

console.log(`${passed} checks passed`);
