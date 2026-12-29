// Node side of tests/test_engine_believe.py: runs the JavaScript believability check
// (web/engine/believe.js) on cases written by the Python test, so its numbers can be compared
// with pulsescape/confidence/believe.py.
//
// node tests/js_engine_believe.mjs <cases.json>
//
// The file holds a list of cases. A case is either
//   { n, r, t, rgb, count, face, eyes, side, centreY, aspect, asks: [{ bpm, end }, ...] }
//     (flat lists in the layout of web/engine/believe.js; null stands for NaN, since JSON has
//     no NaN; `end` null = up to the last frame), answered with one { scores, confidence,
//     verdict } per ask, or
//   { scores: [...], bpm }  ready-made scores (to check the rounding and the wording alone),
//     answered with one { confidence, verdict } per entry.
// Prints one JSON line: { answers: the list of answers, case by case; constants: the limits and
// words the JavaScript side uses }.
import { readFileSync } from "node:fs";

import * as believe from "../web/engine/believe.js";

const { confidence, evidence, verdict } = believe;
const constants = {};
for (const name of ["WINDOW_S", "MIN_BPM", "MAX_BPM", "BELIEVED_FROM", "EYE_POINTS", "REASONS", "TOO_LITTLE", "OUT_OF_RANGE"]) {
  constants[name] = believe[name];
}

const numbers = (list) => Float64Array.from(list, (v) => (v === null ? NaN : v));

const cases = JSON.parse(readFileSync(process.argv[2], "utf-8"));
const answers = cases.map((c) => {
  if (c.scores) {
    return c.scores.map((scores) => ({ confidence: confidence(scores), verdict: verdict(scores, c.bpm) }));
  }
  const data = {
    n: c.n, r: c.r, t: numbers(c.t), rgb: numbers(c.rgb), count: numbers(c.count),
    face: Uint8Array.from(c.face), eyes: numbers(c.eyes),
  };
  const centreY = numbers(c.centreY);
  return c.asks.map((ask) => {
    const scores = evidence(data, ask.bpm, { side: c.side, centreY, aspect: c.aspect, end: ask.end });
    return { scores, confidence: confidence(scores), verdict: verdict(scores, ask.bpm) };
  });
});
console.log(JSON.stringify({ answers, constants }));
