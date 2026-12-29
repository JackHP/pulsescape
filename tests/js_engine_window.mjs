// Node check of the browser-side 10 s reading (web/engine/window.js, filters.js, resample.js).
// argv[2]: a JSON file written by tests/test_engine_window.py; prints one JSON line of results
// for that test to compare with the Python originals.
import { readFileSync } from "node:fs";
import { bandpass } from "../web/engine/filters.js";
import { resampleUniform } from "../web/engine/resample.js";
import { compute, peakAndSnr, pos } from "../web/engine/window.js";

const input = JSON.parse(readFileSync(process.argv[2], "utf8"));
const f64 = (list) => Float64Array.from(list.flat(Infinity), (v) => (v === null ? NaN : v));
const plain = (a) => Array.from(a, (v) => (Number.isFinite(v) ? v : null));

const out = { bandpass: [], resample: [], pos: [], peaks: [], compute: [] };
for (const c of input.bandpass) out.bandpass.push(plain(bandpass(f64(c.x), c.fs, c.low, c.high)));
for (const c of input.resample) {
  const r = resampleUniform(f64(c.t_ms), f64(c.values), c.t_ms.length, c.c, c.fs);
  out.resample.push({ t: plain(r.t), out: plain(r.out), valid: Array.from(r.valid) });
}
for (const c of input.pos) out.pos.push(plain(pos(f64(c.rgb), c.rgb.length, c.fs)));
for (const c of input.peaks) {
  const r = peakAndSnr(f64(c.x), c.fs);
  out.peaks.push([r.bpm, Number.isFinite(r.snrDb) ? r.snrDb : null]);
}
for (const c of input.compute) {
  const n = c.t_ms.length;
  out.compute.push(compute({ n, p: c.p, tMs: f64(c.t_ms), rgb: f64(c.rgb), count: f64(c.count), usable: Uint8Array.from(c.usable) }));
}
console.log(JSON.stringify(out));
