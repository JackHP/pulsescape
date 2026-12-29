// Before and after: two 3D faces side by side, one drawn from a saved
// baseline ("before"), one from the map now. Two things make them comparable:
// they turn together, and they are coloured on ONE scale.
//
// The drawing is face3d.js (one createFace3D per face); this file is only the
// two rules, kept free of three.js so they can be tested in node
// (tests/js_pair.mjs).

import { viewRange } from "./face3d.js";

const same = (a, b) => Math.abs(a.yaw - b.yaw) < 1e-6 && Math.abs(a.pitch - b.pitch) < 1e-6;

/**
 * Keep two faces turned alike. a, b: anything with getTurn() -> {yaw, pitch}
 * and setTurn({yaw, pitch}) (face3d.js). Call sync() once per drawn frame:
 * whichever face was turned since the last call (dragged, or faced forward
 * again by a double click) leads, and the other follows it.
 */
export function linkTurns(a, b) {
  let last = a.getTurn();
  b.setTurn(last);
  return {
    sync() {
      const ta = a.getTurn();
      const tb = b.getTurn();
      if (!same(ta, last)) b.setTurn(ta); // a was turned: b follows
      else if (!same(tb, last)) a.setTurn(tb); // b was turned: a follows
      last = a.getTurn(); // (what a really took: its own limits may clip the turn)
      if (!same(b.getTurn(), last)) b.setTurn(last);
    },
  };
}

/**
 * One colour scale for both faces: the wider of the two maps' own ranges.
 * Some views scale their colours to the data (strength, timing, the slowed
 * heartbeat). Side by side that would be a lie: each face would use its whole
 * scale, and a face that pulses half as strongly would look just as vivid.
 * maps: the maps shown (null for one that is missing).
 */
export function sharedRange(view, maps) {
  const ranges = maps.filter(Boolean).map((m) => viewRange(view, m));
  if (!ranges.length) return viewRange(view, null);
  return ranges.reduce((wide, r) => (r.max - r.min > wide.max - wide.min ? r : wide));
}
