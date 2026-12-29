// Unit tests for the pure helpers in web/viewer/face3d.js (no browser, no three.js).
// Run by tests/test_p2_viewer.py; prints one line per check, exits 1 on the first failure.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  FADE, LOW_CONFIDENCE_RGB, NOT_MEASURED_RGB, SCALES, VIEWS, beatAt, canonicalShape, fitShape, mapContext,
  niceCeil, parseObj, regionColour, regionColours, scaleColour, slowPhase, staleMapText, symmetryById,
  symmetrySummary, triangleRegions, valueToT, viewRange,
} from "../web/viewer/face3d.js";

const repo = new URL("../", import.meta.url);
const read = (p) => readFileSync(new URL(p, repo), "utf8");
const obj = parseObj(read("shared/canonical_face_model.obj"));
const regionsJson = JSON.parse(read("shared/regions.json"));
const fixture = JSON.parse(read("web/viewer/fixtures/map-demo.json"));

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

// Relative luminance (how light a colour looks), sRGB in 0..1.
const lin = (c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const luminance = ([r, g, b]) => 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
const close = (a, b, tol = 1e-9) => a.every((v, i) => Math.abs(v - b[i]) <= tol);
const region = (over = {}) => ({
  id: "R01", strength: 0.3, strength_err: 0.03, delay_ms: 0, delay_err_ms: 5, correlation: 0.8,
  confidence: 0.9, reasons: [], pixels: 800, beat: Array.from({ length: 32 }, (_, k) => 0.3 * Math.cos((2 * Math.PI * k) / 32)),
  ...over,
});
const mapOf = (regions, extra = {}) => ({ status: "ok", regions, beat_samples: 32, ...extra });

// ---- colour scales ---------------------------------------------------------------

check("scale ends are the first and last stops; t is clamped; NaN gives null", () => {
  for (const [name, stops] of Object.entries(SCALES)) {
    assert.ok(close(scaleColour(name, 0), stops[0]), name);
    assert.ok(close(scaleColour(name, 1), stops.at(-1)), name);
    assert.ok(close(scaleColour(name, -3), stops[0]), name);
    assert.ok(close(scaleColour(name, 7), stops.at(-1)), name);
    assert.equal(scaleColour(name, NaN), null);
    assert.equal(scaleColour(name, undefined), null);
  }
});

check("sequential scales get steadily lighter (readable in greyscale / colour-blind)", () => {
  for (const name of ["viridis", "plasma"]) {
    let prev = -1;
    for (let k = 0; k <= 100; k++) {
      const y = luminance(scaleColour(name, k / 100));
      assert.ok(y >= prev - 1e-9, `${name} at ${k}`);
      prev = y;
    }
  }
  let prev = 2;
  for (let k = 0; k <= 100; k++) { // the heartbeat scale goes from pale to dark red
    const y = luminance(scaleColour("flush", k / 100));
    assert.ok(y <= prev + 1e-9, `flush at ${k}`);
    prev = y;
  }
});

check("diverging scale: blue end, pale middle, red end", () => {
  const [lo, mid, hi] = [0, 0.5, 1].map((t) => scaleColour("blueRed", t));
  assert.ok(lo[2] > lo[0] + 0.3, "low end is blue");
  assert.ok(hi[0] > hi[2] + 0.3, "high end is red");
  assert.ok(luminance(mid) > luminance(lo) && luminance(mid) > luminance(hi), "middle is the palest");
});

check("no view's colour scale passes near the two greys ('not trusted', 'not measured')", () => {
  const dist = (a, b) => Math.hypot(...a.map((v, i) => v - b[i]));
  for (const view of Object.values(VIEWS)) {
    for (let k = 0; k <= 100; k++) {
      const c = scaleColour(view.scale, k / 100);
      assert.ok(dist(c, LOW_CONFIDENCE_RGB) > 0.15, `${view.scale} at ${k / 100} looks like low-confidence grey`);
      assert.ok(dist(c, NOT_MEASURED_RGB) > 0.15, `${view.scale} at ${k / 100} looks like not-measured grey`);
    }
  }
});

// ---- value -> colour per view ---------------------------------------------------------

check("strength: more strength, lighter colour (monotonic)", () => {
  const values = [0.02, 0.05, 0.1, 0.15, 0.2, 0.3, 0.4, 0.5];
  const map = mapOf(values.map((s, i) => region({ id: `R${i}`, strength: s })));
  const ctx = mapContext(map);
  const range = viewRange("strength", map);
  assert.ok(range.max >= 0.5 && range.min === 0);
  const ys = values.map((_, i) => luminance(regionColour("strength", `R${i}`, ctx, range)));
  for (let i = 1; i < ys.length; i++) assert.ok(ys[i] > ys[i - 1], `strength ${values[i]}`);
});

check("timing, confidence, change and heartbeat map values monotonically onto their scales", () => {
  const ranges = { timing: viewRange("timing", null), confidence: viewRange("confidence", null), change: viewRange("change", null) };
  for (const [view, range] of Object.entries(ranges)) {
    let prev = -Infinity;
    for (let k = 0; k <= 20; k++) {
      const v = range.min + ((range.max - range.min) * k) / 20;
      const t = valueToT(view, v, range);
      assert.ok(t > prev, `${view} at ${v}`);
      prev = t;
    }
  }
  // Heartbeat: + = darker skin (more blood, as maps.py defines it) at the dark-red end.
  const range = viewRange("animation", mapOf([region()]));
  assert.ok(valueToT("animation", range.max, range) === 1 && valueToT("animation", range.min, range) === 0);
});

check("low confidence (< 0.5) is grey in every view except confidence itself", () => {
  const map = mapOf([region({ id: "R01", confidence: 0.3, reasons: ["few pixels"], beat: null }), region({ id: "L01", confidence: 0.49 })], {
    symmetry: { pairs: [{ right: "R01", left: "L01", ratio: 1.1, ratio_err: 0.05, significant: true }], index: 0, index_err: 0.1, significant: false },
    baseline: { name: "b", compare: { regions: [{ id: "R01", change: 0.2, change_err: 0.05, significant: true },
                                                  { id: "L01", change: -0.2, change_err: 0.05, significant: true }], summary: "" } },
  });
  const ctx = mapContext(map);
  for (const view of ["strength", "timing", "symmetry", "change", "animation"]) {
    const range = viewRange(view, map);
    for (const id of ["R01", "L01"]) assert.deepEqual(regionColour(view, id, ctx, range, 0.25), LOW_CONFIDENCE_RGB, `${view} ${id}`);
  }
  const conf = regionColour("confidence", "R01", ctx, viewRange("confidence", map));
  assert.notDeepEqual(conf, LOW_CONFIDENCE_RGB);
});

check("a confident region whose mirror isn't confident is grey in the symmetry view", () => {
  const map = mapOf([region({ id: "R01" }), region({ id: "L01", confidence: 0.2 })], {
    symmetry: { pairs: [{ right: "R01", left: "L01", ratio: 0.7, ratio_err: 0.05, significant: true }] },
  });
  assert.deepEqual(regionColour("symmetry", "R01", mapContext(map), viewRange("symmetry", map)), LOW_CONFIDENCE_RGB);
});

check("no map, warming up, unknown region or no baseline: neutral 'not measured' grey", () => {
  const warming = { status: "warming_up", seconds: 5, needed: 20, regions: [region()] };
  assert.deepEqual(regionColour("strength", "R01", mapContext(null), viewRange("strength", null)), NOT_MEASURED_RGB);
  assert.deepEqual(regionColour("strength", "R01", mapContext(warming), viewRange("strength", warming)), NOT_MEASURED_RGB);
  const ok = mapOf([region()]);
  assert.deepEqual(regionColour("strength", "L42", mapContext(ok), viewRange("strength", ok)), NOT_MEASURED_RGB);
  assert.deepEqual(regionColour("change", "R01", mapContext({ ...ok, baseline: null }), viewRange("change", ok)), NOT_MEASURED_RGB);
  assert.notDeepEqual(NOT_MEASURED_RGB, LOW_CONFIDENCE_RGB);
});

check("symmetry: ratio = left/right; the weaker side is blue, the stronger red; within the noise is faded", () => {
  const map = mapOf([region({ id: "R01" }), region({ id: "L01" }), region({ id: "R02" }), region({ id: "L02" })], {
    symmetry: { pairs: [
      { right: "R01", left: "L01", ratio: 0.8, ratio_err: 0.03, significant: true },
      { right: "R02", left: "L02", ratio: 0.8, ratio_err: 0.3, significant: false },
    ] },
  });
  const s = symmetryById(map);
  assert.equal(s.get("L01").ratio, 0.8);
  assert.ok(Math.abs(s.get("R01").ratio - 1.25) < 1e-12);
  const ctx = mapContext(map);
  const range = viewRange("symmetry", map);
  const [l1, r1, l2] = ["L01", "R01", "L02"].map((id) => regionColour("symmetry", id, ctx, range));
  assert.ok(l1[2] > l1[0], "left (weaker) is blue");
  assert.ok(r1[0] > r1[2], "right (stronger) is red");
  const mid = scaleColour("blueRed", 0.5);
  const dist = (a, b) => Math.hypot(...a.map((v, i) => v - b[i]));
  assert.ok(dist(l2, mid) < dist(l1, mid) * (1 - FADE + 0.01), "not significant: faded towards the middle");
});

check("timing: faded unless the delay is beyond 2 uncertainties", () => {
  const map = mapOf([region({ id: "A", delay_ms: 15, delay_err_ms: 5 }), region({ id: "B", delay_ms: 15, delay_err_ms: 10 })]);
  const ctx = mapContext(map);
  const range = viewRange("timing", map);
  const mid = scaleColour("blueRed", 0.5);
  const dist = (a) => Math.hypot(...a.map((v, i) => v - mid[i]));
  assert.ok(dist(regionColour("timing", "B", ctx, range)) < dist(regionColour("timing", "A", ctx, range)));
});

check("strength range ignores low-confidence regions", () => {
  const map = mapOf([region({ strength: 0.3 }), region({ id: "X", strength: 9, confidence: 0.1 })]);
  assert.equal(viewRange("strength", map).max, niceCeil(0.3));
});

check("timing range: at least ±20 ms, and one outlier doesn't stretch it", () => {
  const delays = [...Array.from({ length: 30 }, (_, i) => -14 + i), 80];
  const map = mapOf(delays.map((d, i) => region({ id: `R${i}`, delay_ms: d })));
  assert.equal(viewRange("timing", map).max, 20);
  assert.equal(viewRange("timing", mapOf([region({ delay_ms: 3 })])).max, 20);
});

// ---- the slow-motion heartbeat ------------------------------------------------------------

check("beatAt: exact at samples, straight line between, wraps round, null when unknown", () => {
  const beat = [0, 1, 2, 3];
  assert.equal(beatAt(beat, 0), 0);
  assert.equal(beatAt(beat, 0.5), 2);
  assert.equal(beatAt(beat, 0.125), 0.5);
  assert.equal(beatAt(beat, 0.875), 1.5); // between the last point (3) and the first (0)
  assert.equal(beatAt(beat, 1.25), 1); // phase wraps
  assert.equal(beatAt(beat, -0.25), 3);
  assert.equal(beatAt(null, 0.3), null);
  assert.equal(beatAt([], 0.3), null);
  assert.equal(beatAt([0, null, 2], 0.5), null);
});

check("slowPhase: one cycle per period, wrapping 0..1", () => {
  assert.equal(slowPhase(1000, 1000, 2), 0);
  assert.equal(slowPhase(2000, 1000, 2), 0.5);
  assert.ok(Math.abs(slowPhase(3500, 1000, 2) - 0.25) < 1e-12);
  assert.ok(slowPhase(0, 1000, 2) >= 0);
});

check("animation colours follow the beat (darker skin -> darker red)", () => {
  const map = mapOf([region()]); // beat = 0.3 cos: +0.3 (darkest) at phase 0, -0.3 at phase 0.5
  const ctx = mapContext(map);
  const range = viewRange("animation", map);
  const y0 = luminance(regionColour("animation", "R01", ctx, range, 0));
  const y5 = luminance(regionColour("animation", "R01", ctx, range, 0.5));
  assert.ok(y0 < y5, "darkest at the reference peak (phase 0), lightest half a beat later");
});

// ---- numbers and words ----------------------------------------------------------------

check("niceCeil rounds up to round numbers", () => {
  for (const [x, want] of [[0.37, 0.4], [0.4, 0.4], [23, 25], [0.051, 0.06], [1, 1], [101, 120]]) {
    assert.ok(Math.abs(niceCeil(x) - want) < 1e-12, `${x}`);
  }
  assert.equal(niceCeil(0), 1);
  assert.equal(niceCeil(NaN), 1);
});

check("stale text keeps the page's reason and says the map isn't live", () => {
  assert.equal(staleMapText("Phone disconnected: last reading shown, not live"), "Phone disconnected: last map shown, not live");
  assert.equal(staleMapText("Replay finished: last reading shown"), "Replay finished: last map shown, not live");
  assert.equal(staleMapText("No map update from the server for 5 s"), "No map update from the server for 5 s: last map shown, not live");
});

check("symmetry summary in plain words with its uncertainty", () => {
  const s = symmetrySummary(fixture);
  assert.match(s.text, /left side pulses more weakly/);
  assert.match(s.text, /asymmetry index −0\.1\d ± /); // (left - right) / (left + right): left weaker is negative
  assert.match(s.text, /beyond the uncertainty/);
  const even = mapOf(["01", "02", "03"].flatMap((n) => [region({ id: `R${n}` }), region({ id: `L${n}` })]), {
    symmetry: { pairs: ["01", "02", "03"].map((n) => ({ right: `R${n}`, left: `L${n}`, ratio: 1.02, ratio_err: 0.1, significant: false })),
                index: 0.01, index_err: 0.03, significant: false },
  });
  assert.match(symmetrySummary(even).text, /no clear difference .*within the uncertainty/);
  assert.match(symmetrySummary(null).text, /not available/);
});

// ---- the face's shape ------------------------------------------------------------------------

check("every region triangle is a triangle of the face mesh, none claimed twice", () => {
  const owner = triangleRegions(obj.triangles, regionsJson.regions);
  const total = regionsJson.regions.reduce((n, r) => n + r.triangles.length, 0);
  assert.equal(obj.vertices.length / 3, 468);
  assert.equal([...owner].filter((k) => k >= 0).length, total);
  const counts = new Array(regionsJson.regions.length).fill(0);
  for (const k of owner) if (k >= 0) counts[k]++;
  regionsJson.regions.forEach((r, k) => assert.equal(counts[k], r.triangles.length, r.id));
});

// Landmarks as the phone's tracker gives them: a turned, tilted head in a
// 720x1280 portrait frame, x/y in 0..1, depth squashed to its own scale.
function trackerLandmarks(yawDeg, rollDeg, depthScale) {
  const v = obj.vertices;
  const [yaw, roll] = [yawDeg, rollDeg].map((d) => (d * Math.PI) / 180);
  const out = [];
  for (let i = 0; i < v.length / 3; i++) {
    let [x, y, z] = [v[3 * i], v[3 * i + 1], v[3 * i + 2]];
    [x, z] = [x * Math.cos(yaw) + z * Math.sin(yaw), -x * Math.sin(yaw) + z * Math.cos(yaw)];
    [x, y] = [x * Math.cos(roll) - y * Math.sin(roll), x * Math.sin(roll) + y * Math.cos(roll)];
    out.push([(360 + 30 * x) / 720, (576 - 30 * y) / 1280, (-30 * z * depthScale) / 720]);
  }
  for (let k = 0; k < 10; k++) out.push(out[0]); // irises
  return out;
}

check("shape from landmarks: head turn, tilt, frame aspect and depth scale undone (cm, facing the viewer)", () => {
  const want = canonicalShape(obj.vertices);
  for (const [yaw, roll, depth] of [[0, 0, 1], [20, -8, 1], [-15, 6, 0.25]]) {
    const got = fitShape(trackerLandmarks(yaw, roll, depth), obj.vertices);
    const err = Math.max(...got.map((v, i) => Math.abs(v - want[i])));
    assert.ok(err < 1e-3, `yaw ${yaw} roll ${roll} depth ${depth}: ${err} cm`);
  }
  const known = fitShape(trackerLandmarks(10, 3, 1), obj.vertices, { aspect: 1280 / 720 });
  assert.ok(Math.max(...known.map((v, i) => Math.abs(v - want[i]))) < 1e-3, "with the frame's aspect given");
});

check("mirror view: the subject's right side appears on the screen's right", () => {
  const shape = fitShape(trackerLandmarks(0, 0, 1), obj.vertices); // mirror = true by default
  const unmirrored = fitShape(trackerLandmarks(0, 0, 1), obj.vertices, { mirror: false });
  const r01 = regionsJson.regions.find((r) => r.id === "R07");
  const verts = [...new Set(r01.triangles.flat())];
  const meanX = (s) => verts.reduce((a, v) => a + s[3 * v], 0) / verts.length;
  assert.ok(meanX(shape) > 0, "right side on the right (as in a mirror)");
  assert.ok(meanX(unmirrored) < 0, "unmirrored: as the camera sees it");
  // In the camera image (not mirrored) the subject's right is on the image's left.
  const lm = trackerLandmarks(0, 0, 1);
  assert.ok(verts.reduce((a, v) => a + lm[v][0], 0) / verts.length < 0.5);
});

check("unusable landmarks give null (the canonical face is drawn instead)", () => {
  assert.equal(fitShape(null, obj.vertices), null);
  assert.equal(fitShape([[0.5, 0.5, 0]], obj.vertices), null);
  const bad = trackerLandmarks(0, 0, 1);
  bad[10] = [NaN, 0.5, 0];
  assert.equal(fitShape(bad, obj.vertices), null);
  assert.equal(fitShape(Array.from({ length: 478 }, () => [0.5, 0.5, 0]), obj.vertices), null); // all in one point
});

// ---- the demo fixture through every view ----------------------------------------------------------

check("the fixture colours every region in every view, with finite colours", () => {
  const ids = regionsJson.regions.map((r) => r.id);
  const ctx = mapContext(fixture);
  for (const view of Object.keys(VIEWS)) {
    const colours = regionColours(view, ids, ctx, viewRange(view, fixture), 0.3);
    assert.equal(colours.length, ids.length);
    for (const c of colours) assert.ok(c.length === 3 && c.every((v) => Number.isFinite(v) && v >= 0 && v <= 1), view);
  }
  assert.ok(fitShape(fixture.landmarks, obj.vertices), "fixture landmarks fit");
});

console.log(JSON.stringify({ passed }));
