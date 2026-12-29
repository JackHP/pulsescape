// Unit tests for the pure helpers behind "the pulse on a 3D scan of your face":
// web/viewer/scanface.js (the fit, the cut, the blending) and the red/blue rule in face3d.js.
// No browser, no three.js. Run by tests/test_scans.py; one line per check, exits 1 on the first failure.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  FLUSH, LOW_CONFIDENCE_RGB, NOT_MEASURED_RGB, VIEWS, flushAmounts, mapContext, parseObj, pumpAt, regionColour,
  triangleRegions, typicalStrength, viewRange,
} from "../web/viewer/face3d.js";
import {
  DEPTH_CM, LANDMARKS, LOW_PAINT, MAX_RESIDUAL_CM, PAINT_OPACITY, applyFit, canonicalPoints, cutToMask, fitFromView, fitProblem,
  landmarkPaint, landmarkRegions, mat3, regionPaint, rotationOf, similarity,
} from "../web/viewer/scanface.js";

const repo = new URL("../", import.meta.url);
const read = (p) => readFileSync(new URL(p, repo), "utf8");
const obj = parseObj(read("shared/canonical_face_model.obj"));
const regionsJson = JSON.parse(read("shared/regions.json"));
const regions = regionsJson.regions;
const ids = regions.map((r) => r.id);
const fixture = JSON.parse(read("web/viewer/fixtures/map-demo.json"));
const canonical = canonicalPoints(obj.vertices);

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
const near = (a, b, tol, what = "") => assert.ok(Math.abs(a - b) <= tol, `${what} ${a} vs ${b} (tolerance ${tol})`);

// The same "random" numbers every run.
let seed = 12345;
const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);

// A scan stand-in: the canonical face (cm, facing forwards) carried into "scan space" by a known
// turn, size and shift: p = turn^T (c / size) + shift. A true fit must find them again.
const TURN = mat3.mul(mat3.turn(0.3, 2.2), mat3.turn(-0.2, 0.4)); // any which way
const SIZE = 100; // the scan in metres, the face in cm
const SHIFT = [0.4, -1.3, 2.0];
const toScan = (c) => mat3.apply(mat3.t(TURN), c).map((v, k) => v / SIZE + SHIFT[k]);

check("rotationOf: the pure turn inside a stretched matrix; no answer for a mirror image", () => {
  const stretched = mat3.mul(TURN, [3, 0, 0, 0, 3, 0, 0, 0, 3]);
  rotationOf(stretched).forEach((v, i) => near(v, TURN[i], 1e-9));
  near(mat3.det(rotationOf(stretched)), 1, 1e-9);
  assert.equal(rotationOf([-1, 0, 0, 0, 1, 0, 0, 0, 1]), null);
  assert.equal(rotationOf([1, 0, 0, 0, 1, 0, 0, 0, 0]), null); // flat
  near(mat3.angleDeg(mat3.turn(0, Math.PI / 6)), 30, 1e-9);
});

check("similarity: a known turn, size and shift are found again", () => {
  const from = canonical.slice(0, 60).map(toScan);
  const sim = similarity(from, canonical.slice(0, 60));
  sim.rotation.forEach((v, i) => near(v, TURN[i], 1e-7));
  near(sim.scale, SIZE, 1e-5);
  assert.ok(sim.rms < 1e-6);
  assert.equal(similarity(from.slice(0, 3), canonical.slice(0, 3)), null); // too few
  const mirrored = canonical.slice(0, 60).map(([x, y, z]) => toScan([-x, y, z]));
  assert.equal(similarity(mirrored, canonical.slice(0, 60)), null);
});

// One look at that stand-in from a view some way off face-on, as scanfit.js would deliver it.
function lookAt(view, origin, { miss = () => false } = {}) {
  return canonical.map((c, i) => {
    const p = toScan(c);
    const v = mat3.apply(view, [p[0] - origin[0], p[1] - origin[1], p[2] - origin[2]]);
    return { x: v[0], y: v[1], z: miss(i) ? null : v[2] };
  });
}

check("fitFromView: the scan comes out face-on in cm, on the generic face, from an oblique view", () => {
  const origin = [0.5, -1.2, 1.9];
  const view = mat3.mul(mat3.turn(0.1, 0.35), TURN); // 20-odd degrees off face-on
  const fit = fitFromView({ viewRotation: view, origin, points: lookAt(view, origin) }, canonical);
  assert.equal(fit.error, undefined);
  assert.equal(fit.hits, LANDMARKS);
  assert.ok(fit.residual_cm < 1e-3, `residual ${fit.residual_cm}`);
  near(fit.scale, SIZE, 1e-3);
  fit.rotation.forEach((v, i) => near(v, TURN[i], 1e-6));
  fit.landmarks.forEach((q, i) => q.forEach((v, k) => near(v, canonical[i][k], 2e-3, `landmark ${i}`)));
  near(fit.turn_deg, mat3.angleDeg(mat3.turn(0.1, 0.35)), 1e-3);
  assert.equal(fitProblem(fit), null);
  // The whole scan through the fit: its points land on the generic face.
  const q = applyFit(Float32Array.from(canonical.map(toScan).flat()), fit);
  canonical.forEach((c, i) => c.forEach((v, k) => near(q[3 * i + k], v, 5e-3)));
});

check("fitFromView: points that fell beside the scan get the generic face's depth; too few hits is refused", () => {
  const origin = [0.4, -1.3, 2.0];
  const view = TURN;
  const some = fitFromView({ viewRotation: view, origin, points: lookAt(view, origin, { miss: (i) => i % 5 === 0 }) }, canonical);
  assert.equal(some.hits, LANDMARKS - Math.ceil(LANDMARKS / 5));
  some.landmarks.forEach((q, i) => q.forEach((v, k) => near(v, canonical[i][k], 2e-3, `landmark ${i}`)));
  const few = fitFromView({ viewRotation: view, origin, points: lookAt(view, origin, { miss: (i) => i % 2 === 0 }) }, canonical);
  assert.match(few.error, /only 234 of 468/);
  assert.match(fitProblem(few), /only 234/);
  assert.match(fitProblem({ hits: 468, residual_cm: MAX_RESIDUAL_CM + 0.1 }), /not shaped like a face/);
  assert.match(fitProblem(null), /no face/);
});

check("fitFromView: points that landed on what lies behind the face (strays) do not pull the fit", () => {
  const origin = SHIFT;
  const points = lookAt(TURN, origin);
  const strays = [10, 152, 234, 454, 127, 356, 21, 251]; // on the outline: forehead top, chin, both sides
  for (const i of strays) points[i].z -= 0.12; // 12 cm behind, in the scan's metres
  const fit = fitFromView({ viewRotation: TURN, origin, points }, canonical);
  assert.equal(fit.hits, LANDMARKS - strays.length);
  assert.ok(fit.residual_cm < 1e-3, `residual ${fit.residual_cm}`);
  fit.rotation.forEach((v, i) => near(v, TURN[i], 1e-6));
  // The strays get the depth a face has there, not the wall's.
  for (const i of strays) fit.landmarks[i].forEach((v, k) => near(v, canonical[i][k], 2e-3, `stray ${i}`));
});

check("fitFromView: a face of its own shape keeps that shape (only pose and units change)", () => {
  // A longer, narrower face than the generic one: x 0.9, y 1.1.
  const own = canonical.map(([x, y, z]) => [0.9 * x, 1.1 * y, z]);
  const points = own.map((c) => {
    const p = toScan(c);
    const v = mat3.apply(TURN, [p[0] - SHIFT[0], p[1] - SHIFT[1], p[2] - SHIFT[2]]);
    return { x: v[0], y: v[1], z: v[2] };
  });
  const fit = fitFromView({ viewRotation: TURN, origin: SHIFT, points }, canonical);
  const width = (pts) => Math.max(...pts.map((p) => p[0])) - Math.min(...pts.map((p) => p[0]));
  const height = (pts) => Math.max(...pts.map((p) => p[1])) - Math.min(...pts.map((p) => p[1]));
  near(width(fit.landmarks) / height(fit.landmarks), (0.9 * width(canonical)) / (1.1 * height(canonical)), 0.01);
  assert.ok(fit.residual_cm > 0.2 && fit.residual_cm < MAX_RESIDUAL_CM, `residual ${fit.residual_cm}`);
});

const marks = Float32Array.from(canonical.flat());
const owner = triangleRegions(obj.triangles, regions);
const nT = obj.triangles.length / 3;
const corner = (t, k) => canonical[obj.triangles[3 * t + k]];

check("cutToMask: points on the face find their triangle; behind it, beside it and far in front are not face", () => {
  const q = [];
  const truth = [];
  for (let t = 0; t < nT; t++) {
    let [a, b] = [rnd(), rnd()];
    if (a + b > 1) [a, b] = [1 - a, 1 - b];
    const w = [1 - a - b, a, b].map((v) => 0.05 + 0.85 * v); // well inside the triangle
    const [A, B, C] = [corner(t, 0), corner(t, 1), corner(t, 2)];
    const flat = Math.abs((B[0] - A[0]) * (C[1] - A[1]) - (C[0] - A[0]) * (B[1] - A[1]));
    if (flat < 0.05) continue; // nearly edge-on from the front: nothing lands there
    q.push(...[0, 1, 2].map((k) => w[0] * A[k] + w[1] * B[k] + w[2] * C[k]));
    truth.push(t);
  }
  const onFace = truth.length;
  for (let i = 0; i < onFace; i++) q.push(q[3 * i], q[3 * i + 1], q[3 * i + 2] - 9); // the back of the head
  for (let i = 0; i < onFace; i++) q.push(q[3 * i], q[3 * i + 1], q[3 * i + 2] + DEPTH_CM + 1); // a hand in front
  q.push(40, 0, 0, -40, 3, 0, 0, 40, 0); // beside the face
  const cut = cutToMask(Float32Array.from(q), marks, obj.triangles);
  let sameRegion = 0;
  for (let i = 0; i < onFace; i++) {
    const t = cut.tri[i];
    assert.ok(t >= 0, `point ${i} of triangle ${truth[i]} not found`);
    // Its weights rebuild its place: the point lies where the weights say, on that triangle.
    for (let k = 0; k < 3; k++) {
      const rebuilt = cut.bary[3 * i] * corner(t, 0)[k] + cut.bary[3 * i + 1] * corner(t, 1)[k] + cut.bary[3 * i + 2] * corner(t, 2)[k];
      near(rebuilt, q[3 * i + k], k < 2 ? 1e-3 : DEPTH_CM, `point ${i} axis ${k}`);
    }
    near(cut.bary[3 * i] + cut.bary[3 * i + 1] + cut.bary[3 * i + 2], 1, 1e-5);
    if (owner[t] === owner[truth[i]]) sameRegion++;
  }
  assert.ok(sameRegion / onFace > 0.99, `only ${sameRegion} of ${onFace} points in their own region`);
  for (let i = onFace; i < q.length / 3; i++) assert.equal(cut.tri[i], -1, `point ${i} is not face`);
});

const meeting = landmarkRegions(obj.triangles, regions);

check("landmarkRegions: shares add up to the measured part around each mesh point", () => {
  assert.equal(meeting.length, LANDMARKS);
  let whole = 0, none = 0;
  for (const list of meeting) {
    const sum = list.reduce((s, [, w]) => s + w, 0);
    assert.ok(sum <= 1 + 1e-9);
    if (sum > 1 - 1e-9) whole++;
    if (list.length === 0) none++;
  }
  assert.ok(whole > 100, `${whole} points lie wholly in measured skin`);
  assert.ok(none > 30, `${none} points touch no measured skin (eyes, lips, edge)`);
  // A point in the middle of the forehead belongs to forehead regions only.
  assert.ok(meeting[151].length >= 1 && meeting[151].reduce((s, [, w]) => s + w, 0) > 0.99);
});

const ctx = mapContext(fixture);
const typical = typicalStrength(fixture);
const region = (strength, err = 0.01) => ({ strength, strength_err: err, confidence: 0.9 });

check("the red/blue rule: red pumps with the beat by strength, blue is steady for clearly less", () => {
  assert.ok(typical > 0 && ctx.typical === typical);
  near(flushAmounts(region(typical), typical, 1).red, FLUSH.redAtTypical, 1e-9);
  assert.equal(flushAmounts(region(typical), typical, 0).red, 0); // between beats: no red
  near(flushAmounts(region(typical), typical, 0.5).red, FLUSH.redAtTypical / 2, 1e-9);
  near(flushAmounts(region(3 * typical), typical, 1).red, FLUSH.redMax, 1e-9); // as red as it gets
  assert.equal(flushAmounts(region(typical), typical, 1).blue, 0);
  assert.equal(flushAmounts(region(0.85 * typical), typical, 1).blue, 0); // a little less: not blue yet
  near(flushAmounts(region(0.3 * typical), typical, 0).blue, FLUSH.blueMax, 1e-9); // clearly less: full blue, beat or no beat
  near(flushAmounts(region(0.55 * typical), typical, 0).blue, FLUSH.blueMax / 2, 1e-9);
  const noisy = flushAmounts(region(0.3 * typical, typical), typical, 0); // less, but its uncertainty is as large
  near(noisy.blue, FLUSH.blueMax * FLUSH.faint, 1e-9);
  assert.equal(noisy.sure, false);
  assert.ok(flushAmounts(region(0.3 * typical), typical, 1).red < flushAmounts(region(typical), typical, 1).red / 3); // and it hardly flushes
  assert.deepEqual(flushAmounts({ strength: null }, typical, 1), { red: 0, blue: 0, sure: false });
  assert.deepEqual(flushAmounts(region(1), null, 1), { red: 0, blue: 0, sure: false });
});

check("pumpAt: 1 at the top of the average beat, 0 at its lowest; a plain wave without beat shapes", () => {
  const beat = ctx.beat;
  assert.ok(Array.isArray(beat));
  const top = beat.indexOf(Math.max(...beat)), low = beat.indexOf(Math.min(...beat));
  near(pumpAt(beat, top / beat.length), 1, 1e-9);
  near(pumpAt(beat, low / beat.length), 0, 1e-9);
  near(pumpAt(null, 0), 1, 1e-9);
  near(pumpAt(null, 0.5), 0, 1e-9);
  assert.equal(pumpAt(beat, NaN), 0);
});

check("the view on the mask: skin, blue and red; grey where not trusted; a legend of its own", () => {
  assert.equal(VIEWS.flush.custom, true);
  const range = viewRange("flush", fixture);
  const low = fixture.regions.find((r) => r.confidence < 0.5);
  const sure = fixture.regions.find((r) => r.confidence >= 0.5 && r.strength > typical);
  assert.deepEqual(regionColour("flush", low.id, ctx, range, 0), LOW_CONFIDENCE_RGB);
  assert.deepEqual(regionColour("flush", sure.id, mapContext(null), range, 0), NOT_MEASURED_RGB);
  const atTop = regionColour("flush", sure.id, ctx, range, 0);
  const between = regionColour("flush", sure.id, ctx, range, 0.5);
  assert.ok(atTop[0] - atTop[2] > between[0] - between[2], "redder at the top of the beat");
});

check("regionPaint: what goes on the scan in each kind of view", () => {
  const range = viewRange("strength", fixture);
  const low = fixture.regions.find((r) => r.confidence < 0.5);
  const sure = fixture.regions.find((r) => r.confidence >= 0.5 && r.strength > typical);
  const p = regionPaint("strength", sure.id, ctx, range);
  assert.equal(p.a, PAINT_OPACITY);
  assert.equal(p.grey, 0);
  assert.deepEqual(regionPaint("strength", low.id, ctx, range), { rgb: LOW_CONFIDENCE_RGB, a: LOW_PAINT, grey: 1 }); // the skin in grey
  assert.deepEqual(regionPaint("strength", sure.id, mapContext(null), range), { rgb: [0, 0, 0], a: 0, grey: 0 }); // no map: the scan as it is
  const noBaseline = mapContext({ ...fixture, baseline: null });
  assert.equal(regionPaint("change", sure.id, noBaseline, viewRange("change", fixture)).a, 0); // no baseline chosen: no paint
  const flushTop = regionPaint("flush", sure.id, ctx, viewRange("flush", fixture), 0, 1);
  const flushLow = regionPaint("flush", sure.id, ctx, viewRange("flush", fixture), 0, 0);
  assert.ok(flushTop.a >= FLUSH.redAtTypical - 1e-9 && flushTop.rgb[0] > flushTop.rgb[2]); // red on
  assert.equal(flushLow.a, 0); // between beats a region that pulses well shows the scan's own skin
  assert.equal(regionPaint("flush", low.id, ctx, viewRange("flush", fixture), 0, 1).grey, 1);
  // A region clearly weaker than typical: blue under, a little red over it at the top of a beat.
  const weakCtx = mapContext({ ...fixture, regions: fixture.regions.map((r) => (r.id === sure.id ? { ...r, strength: 0.3 * typical, strength_err: 0.001 } : r)) });
  const weak = regionPaint("flush", sure.id, weakCtx, viewRange("flush", fixture), 0, 0);
  near(weak.a, FLUSH.blueMax, 0.02);
  weak.rgb.forEach((v, k) => near(v, FLUSH.blue[k], 1e-9));
});

check("landmarkPaint: paint fades out towards unpainted skin instead of going dark", () => {
  const red = { rgb: [1, 0, 0], a: 0.8, grey: 0 };
  const paints = ids.map(() => red);
  const data = landmarkPaint(paints, meeting);
  assert.equal(data.length, LANDMARKS * 8);
  for (let v = 0; v < LANDMARKS; v++) {
    const share = meeting[v].reduce((s, [, w]) => s + w, 0);
    near(data[4 * v + 3], 0.8 * share, 1e-6, `amount at point ${v}`);
    if (share > 0) near(data[4 * v], 1, 1e-6, `still pure red at point ${v}`); // the colour stays; only its amount drops
    assert.equal(data[4 * (LANDMARKS + v)], 0);
  }
  const grey = landmarkPaint(ids.map(() => ({ rgb: [0.4, 0.4, 0.4], a: LOW_PAINT, grey: 1 })), meeting);
  near(grey[4 * (LANDMARKS + 151)], 1, 1e-6); // the forehead's middle: wholly grey
  assert.ok(landmarkPaint(ids.map(() => null), meeting).every((v) => v === 0));
});

console.log(`${passed} checks passed`);
