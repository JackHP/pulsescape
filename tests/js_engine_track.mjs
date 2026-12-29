// Node side of tests/test_engine_track.py: runs web/engine/clean.js and web/engine/track.js on
// the cases in a JSON file and prints one JSON line with the results, which the Python test
// compares with pulsescape/signal/clean.py and track.py on the same inputs.
//
//   node tests/js_engine_track.mjs cases.json [--time]
//
// The file holds a list of cases; numbers as plain lists, null for NaN. Each has a "kind":
//   follow     t, rgb (n*r*3), count (n*r), face, usable, move (n*4), aspect, n, r, p (optional)
//              -> the cleaned trace and weight, the grid signal, checkpoints of the stages
//              after it, and follow's answer
//   landmarks  landmarks (L*3) -> faceMovement's four numbers
//   forward    E (K*F), weight (K), p (optional) -> the filter-free stages on a given map: the
//              belief after every window's end and the answer from the last
//   evidence   signal, measured (M), movement (M*4 or null), p -> the map from a given signal
//   transition p (optional) -> rows of the transition matrix
// --time: also time cleanTrace and follow on each "follow" case (10 calls each, ms per call).
import { readFileSync } from "node:fs";
import { cleanTrace } from "../web/engine/clean.js";
import {
  BPMS, FS, P, answer, evidenceMap, faceMovement, follow, forward, movementOnGrid, traceOnGrid, transitionMatrix,
} from "../web/engine/track.js";

const F = BPMS.length;
const floats = (list) => Float64Array.from(list, (v) => (v === null ? NaN : v));
const plain = (typed) => Array.from(typed);
const rowOf = (table, k) => plain(table.subarray(k * F, (k + 1) * F));
const timing = process.argv.includes("--time");

function msPerCall(fn, calls = 10) {
  fn(); // once to warm up
  const start = performance.now();
  for (let i = 0; i < calls; i++) fn();
  return (performance.now() - start) / calls;
}

function runFollow(c) {
  const { n, r, aspect } = c;
  const t = floats(c.t), rgb = floats(c.rgb), count = floats(c.count), move = floats(c.move);
  const face = Uint8Array.from(c.face), usable = Uint8Array.from(c.usable);
  const { trace, weight } = cleanTrace(t, rgb, count, n, r);
  const out = { trace: plain(trace), weight: plain(weight) };
  out.follow = follow(t, trace, weight, face, usable, move, aspect, c.p ?? null);
  // The stages one by one, as follow() runs them, so that a difference can be placed.
  if (n) {
    const t0 = t.map((v) => v - t[0]);
    const { grid, signal, measured } = traceOnGrid(t0, trace, weight);
    const movement = movementOnGrid(t0, face, move, aspect, grid);
    const map = evidenceMap(grid, signal, measured, movement, c.p ?? null);
    const K = map.times.length;
    const belief = forward(map.E, map.weight, c.p ?? null);
    Object.assign(out, {
      signal: plain(signal),
      gridMeasured: plain(measured), // 1 where the grid signal is real, 0 in gaps
      movement: movement && plain(movement.filter((_, i) => Math.floor(i / 4) % 10 === 0)), // every 10th grid point
      times: plain(map.times),
      windowWeight: plain(map.weight),
      eLast: rowOf(map.E, K - 1),
      eMiddle: rowOf(map.E, K >> 1),
      swayLast: rowOf(map.sway, K - 1),
      swayMiddle: rowOf(map.sway, K >> 1),
      beliefLast: rowOf(belief, K - 1),
    });
  }
  if (timing) {
    out.ms = {
      cleanTrace: msPerCall(() => cleanTrace(t, rgb, count, n, r)),
      follow: msPerCall(() => follow(t, trace, weight, face, usable, move, aspect, c.p ?? null)),
    };
  }
  return out;
}

function run(c) {
  if (c.kind === "follow") return runFollow(c);
  if (c.kind === "landmarks") return { move: plain(faceMovement(floats(c.landmarks))) };
  if (c.kind === "forward") {
    const weight = floats(c.weight);
    const belief = forward(floats(c.E), weight, c.p ?? null);
    const K = weight.length;
    const last = belief.subarray((K - 1) * F, K * F);
    return { belief: plain(belief), answer: answer(last, 60.0 / { ...P, ...(c.p ?? {}) }.windowS) };
  }
  if (c.kind === "evidence") {
    const signal = floats(c.signal);
    const grid = signal.map((_, m) => m * (1.0 / FS));
    const map = evidenceMap(grid, signal, floats(c.measured), c.movement && floats(c.movement), c.p ?? null);
    return { times: plain(map.times), E: plain(map.E), weight: plain(map.weight), sway: plain(map.sway) };
  }
  if (c.kind === "transition") {
    const T = transitionMatrix(c.p ?? null);
    return { rates: plain(BPMS), first: rowOf(T, 0), middle: rowOf(T, F >> 1), last: rowOf(T, F - 1) };
  }
  throw new Error(`unknown kind of case: ${c.kind}`);
}

const cases = JSON.parse(readFileSync(process.argv[2], "utf8"));
console.log(JSON.stringify(cases.map((c) => ({ name: c.name, ...run(c) }))));
