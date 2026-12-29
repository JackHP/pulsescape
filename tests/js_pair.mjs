// Before and after (web/viewer/pair.js), and how a "weak" region is drawn
// (web/viewer/face3d.js isWeak, web/viewer/scanface.js regionPaint). No browser, no three.js.
// Run by tests/test_ui.py; prints one line per check, exits 1 on the first failure.
import assert from "node:assert/strict";
import {
  FLUSH, LOW_CONFIDENCE_RGB, isWeak, mapContext, regionColour, regionValue, typicalStrength, viewRange,
} from "../web/viewer/face3d.js";
import { linkTurns, sharedRange } from "../web/viewer/pair.js";
import { regionPaint } from "../web/viewer/scanface.js";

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

const beat = Array.from({ length: 32 }, (_, k) => 0.3 * Math.cos((2 * Math.PI * k) / 32));
const region = (over = {}) => ({
  id: "R01", strength: 0.3, strength_err: 0.03, delay_ms: 0, delay_err_ms: 5, correlation: 0.8,
  confidence: 0.9, reasons: [], pixels: 800, beat, weak: false, ...over,
});
const mapOf = (regions, extra = {}) => ({ status: "ok", bpm: 70, regions, beat_samples: 32, ...extra });

// A face of five trusted regions (typical strength 0.3), one weak region and one plainly untrusted one.
const WEAK = region({ id: "L07", strength: 0.04, strength_err: 0.03, confidence: 0.1, delay_ms: null, delay_err_ms: null, beat: null,
  reasons: ["doesn't follow the heartbeat"], weak: true });
const UNTRUSTED = region({ id: "L08", strength: 0.04, strength_err: 0.2, confidence: 0.1, delay_ms: null, delay_err_ms: null, beat: null,
  reasons: ["doesn't follow the heartbeat", "turned away"] });
const face = mapOf([...["R01", "R02", "R03", "R04", "R05"].map((id) => region({ id })), WEAK, UNTRUSTED], {
  baseline: { name: "before", compare: { regions: [{ id: "L07", change: -0.85, change_err: 0.1, significant: true }], summary: "" } },
});
const ctx = mapContext(face);

// ---- a weak region ----------------------------------------------------------------------------------

check("weak is the server's mark on a region that is not trusted; a trusted region is never weak", () => {
  assert.equal(isWeak(WEAK), true);
  assert.equal(isWeak(UNTRUSTED), false);
  assert.equal(isWeak(region({ weak: true })), false); // trusted: it is simply drawn as trusted
  assert.equal(isWeak({ ...WEAK, weak: undefined }), false); // a map saved before the mark existed
  assert.equal(isWeak(null), false);
});

check("typical strength still comes from the trusted regions only", () => {
  assert.equal(typicalStrength(face), 0.3);
});

check("the views of pulse strength draw a weak region by its strength; the plainly untrusted one stays 'not trusted'", () => {
  for (const view of ["flush", "strength", "change"]) {
    assert.equal(regionValue(view, "L07", ctx).kind, "value", view);
    assert.notDeepEqual(regionColour(view, "L07", ctx, viewRange(view, face)), LOW_CONFIDENCE_RGB, view);
  }
  for (const view of ["flush", "strength", "timing", "symmetry", "animation"]) {
    assert.equal(regionValue(view, "L08", ctx).kind, "low", view);
  }
});

check("when it arrives and the shape of its beat are not known for a weak region: 'not trusted' there", () => {
  for (const view of ["timing", "symmetry", "animation"]) assert.equal(regionValue(view, "L07", ctx, 0.2).kind, "low", view);
});

check("on the pulse view a weak region is blue, and bluer than a trusted region of typical strength", () => {
  const blueness = (rgb) => rgb[2] - rgb[0];
  const weak = regionColour("flush", "L07", ctx, viewRange("flush", face), 0.5); // phase 0.5: between beats, no red
  const typical = regionColour("flush", "R01", ctx, viewRange("flush", face), 0.5);
  assert.ok(blueness(weak) > blueness(typical) + 0.2, `${weak} against ${typical}`);
  assert.ok(blueness(weak) > 0, "more blue than red");
});

check("on a scan a weak region gets blue paint, not the 'not trusted' mark", () => {
  const paint = regionPaint("flush", "L07", ctx, viewRange("flush", face), 0.5, 0);
  assert.equal(paint.grey, 0);
  assert.ok(paint.a > 0.3 && paint.rgb.every((v, k) => Math.abs(v - FLUSH.blue[k]) < 1e-9));
  assert.equal(regionPaint("flush", "L08", ctx, viewRange("flush", face), 0.5, 0).grey, 1);
});

// ---- two faces, one scale ---------------------------------------------------------------------------

check("both faces are coloured on the wider of their two scales", () => {
  const strong = mapOf([region({ strength: 0.6 })]);
  const faint = mapOf([region({ strength: 0.15 })]);
  const own = viewRange("strength", faint);
  const shared = sharedRange("strength", [strong, faint]);
  assert.ok(own.max < shared.max);
  assert.deepEqual([shared.min, shared.max], [viewRange("strength", strong).min, viewRange("strength", strong).max]);
  assert.deepEqual(sharedRange("strength", [faint, strong]).max, shared.max); // whichever comes first
  // on its own scale the faint face would use the top colour; on the shared one it does not
  const top = regionColour("strength", "R01", mapContext(faint), own);
  const fair = regionColour("strength", "R01", mapContext(faint), shared);
  assert.notDeepEqual(top, fair);
});

check("a missing map leaves the other one's scale; no map at all gives the empty scale", () => {
  const one = mapOf([region({ strength: 0.6 })]);
  assert.equal(sharedRange("strength", [null, one]).max, viewRange("strength", one).max);
  assert.equal(sharedRange("strength", [null, null]).max, viewRange("strength", null).max);
  assert.equal(sharedRange("confidence", [one, null]).max, 1); // fixed scales stay as they are
});

// ---- two faces turning together -----------------------------------------------------------------------

/** A stand-in for a 3D face: remembers how far it is turned, within its own limit. */
function turnable(limit = 1.2) {
  let turn = { yaw: 0, pitch: 0 };
  const clip = (v) => Math.max(-limit, Math.min(limit, v));
  return {
    getTurn: () => ({ ...turn }),
    setTurn: (t) => (turn = { yaw: clip(t.yaw), pitch: clip(t.pitch) }),
    drag: (t) => (turn = { yaw: clip(t.yaw), pitch: clip(t.pitch) }), // the user's hand
  };
}

check("turning either face turns the other; a double click (back to 0) is followed too", () => {
  const a = turnable();
  const b = turnable();
  const link = linkTurns(a, b);
  a.drag({ yaw: 0.4, pitch: 0.1 });
  link.sync();
  assert.deepEqual(b.getTurn(), { yaw: 0.4, pitch: 0.1 });
  b.drag({ yaw: -0.7, pitch: 0.2 });
  link.sync();
  assert.deepEqual(a.getTurn(), { yaw: -0.7, pitch: 0.2 });
  b.drag({ yaw: 0, pitch: 0 });
  link.sync();
  assert.deepEqual(a.getTurn(), { yaw: 0, pitch: 0 });
  link.sync(); // nothing moved: nothing changes
  assert.deepEqual([a.getTurn(), b.getTurn()], [{ yaw: 0, pitch: 0 }, { yaw: 0, pitch: 0 }]);
});

check("a face that starts turned brings the other with it, and a clipped turn ends alike on both", () => {
  const a = turnable();
  a.drag({ yaw: 0.5, pitch: 0 });
  const b = turnable();
  linkTurns(a, b);
  assert.deepEqual(b.getTurn(), { yaw: 0.5, pitch: 0 });
  // b can turn all the way round (an unmatched scan), a cannot: both end where a can go
  const free = turnable(Infinity);
  const link = linkTurns(a, free);
  free.drag({ yaw: 3, pitch: 0 });
  link.sync();
  assert.deepEqual(a.getTurn(), { yaw: 1.2, pitch: 0 });
  assert.deepEqual(free.getTurn(), { yaw: 1.2, pitch: 0 });
});

console.log(`${passed} checks passed`);
