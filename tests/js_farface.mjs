// Node check of the search for a far face (web/phone/farface.js) and of the mesh feed's cut-out
// (web/phone/meshfeed.js). Prints one JSON line for tests/test_farface.py.
import { FRAMES_EACH, FaceSearch, HOLD_FRAMES, MIN_SIDE, SWEEP_EACH, SWEEP_PER_ROUND, WIDEN_AFTER_FRAMES, faceBox, mapBack, searchWindows, sweepWindows } from "../web/phone/farface.js";
import { MeshFeed } from "../web/phone/meshfeed.js";

const W = 720, H = 1280;

/** A stand-in face: points on the corners and in the middle of a box, as fractions of the picture. */
function faceAt(cx, cy, width, w = W, h = H) {
  const height = 1.3 * width;
  return [[-0.5, -0.5], [0.5, -0.5], [0.5, 0.5], [-0.5, 0.5], [0, 0]].map(([dx, dy]) => ({
    x: (cx + dx * width) / w, y: (cy + dy * height) / h, z: 0.01,
  }));
}

/**
 * A stand-in mesh that behaves like the real one where it matters here (measured with the real
 * model, experiments/far_face.mjs): a face is found only if it lies wholly inside the picture
 * it is shown AND is at least a tenth of that picture's longer side wide.
 */
function finds(face, win, w = W, h = H) {
  const box = faceBox(face, w, h);
  const area = win ? { x: win.x, y: win.y, wide: win.side, high: win.side } : { x: 0, y: 0, wide: w, high: h };
  const inside = box.x0 >= area.x && box.x1 <= area.x + area.wide && box.y0 >= area.y && box.y1 <= area.y + area.high;
  return inside && box.width / Math.max(area.wide, area.high) >= 0.1;
}

/** Run the search on a face (faceOf(frame); null = nobody), and note what happened frame by frame. */
function run(faceOf, frames, { w = W, h = H, search = new FaceSearch(), at = {} } = {}) {
  const log = [];
  const notes = [];
  for (let i = 0; i < frames; i++) {
    if (i in at) at[i](search);
    const there = faceOf(i); // one face, or several (the first that the mesh can see in this place is the one it reports)
    const win = search.window(w, h);
    const seen = (Array.isArray(there?.[0]) ? there : [there]).find((face) => face && finds(face, win, w, h)) ?? null;
    const note = search.saw(seen);
    if (note) notes.push([i, note]);
    log.push([win ? win.side : 0, seen ? 1 : 0]);
  }
  return { log, notes, search };
}
const firstFound = (log) => log.findIndex(([, found]) => found);
const lostAfterFound = (log) => log.slice(firstFound(log)).filter(([, f]) => !f).length;
const sidesOf = (windows) => windows.map((win) => (win ? win.side : 0));

// --- the places tried --------------------------------------------------------------------------
const windows = { "720x1280": searchWindows(720, 1280), "1280x720": searchWindows(1280, 720), "1080x1920": sidesOf(searchWindows(1080, 1920)),
  "2160x3840": sidesOf(searchWindows(2160, 3840)), "100x100": searchWindows(100, 100), "50x50": searchWindows(50, 50),
  atSpot: searchWindows(720, 1280, { x: 600, y: 200 }), atCorner: searchWindows(720, 1280, { x: 10, y: 10 }) };
const sweep = sweepWindows(720, 1280);
// Every pixel of the picture lies in some square of the sweep, and a face up to half a square wide
// lies wholly inside one wherever it is (they overlap by half).
let uncovered = 0;
for (let y = 0; y < H; y += 5) for (let x = 0; x < W; x += 5) if (!sweep.some((t) => x >= t.x && x < t.x + t.side && y >= t.y && y < t.y + t.side)) uncovered++;
let notInside = 0;
for (let y = 45; y <= H - 45; y += 15) for (let x = 45; x <= W - 45; x += 15) if (!sweep.some((t) => x - 45 >= t.x && x + 45 <= t.x + t.side && y - 45 >= t.y && y + 45 <= t.y + t.side)) notInside++;
const sweeps = { count: sweep.length, side: sweep[0].side, first: sweep.slice(0, 3), uncovered, notInside,
  big: [sweepWindows(2160, 3840).length, sweepWindows(2160, 3840)[0].side], tiny: sweepWindows(200, 200).length };

// --- the points shifted back -------------------------------------------------------------------
const cutOutResult = { faceLandmarks: [[{ x: 0, y: 0, z: 0.1 }, { x: 1, y: 1, z: -0.2 }, { x: 0.5, y: 0.25, z: 0 }]] };
mapBack(cutOutResult, { x: 180, y: 460, side: 360 }, W, H);
const untouched = mapBack({ faceLandmarks: [[{ x: 0.3, y: 0.4, z: 0.1 }]] }, null, W, H);
const noFace = mapBack({ faceLandmarks: [] }, { x: 0, y: 0, side: 360 }, W, H);

// --- nobody there: the middle places, some of the sweep, the middle places again ... -----------
const middleFrames = 7 * FRAMES_EACH; // whole, 720, 360, 180, 90, top, bottom
const roundFrames = middleFrames + SWEEP_PER_ROUND * SWEEP_EACH;
const empty = run(() => null, 2 * roundFrames + 4);
// How long until every square of the sweep has had its turn?
const visited = new Set();
let allSweptAt = null;
{
  const search = new FaceSearch();
  for (let i = 0; i < 600 && allSweptAt === null; i++) {
    const win = search.window(W, H);
    if (win && win.side === sweep[0].side) visited.add(`${win.x},${win.y}`);
    if (visited.size === sweep.length) allSweptAt = i;
    search.saw(null);
  }
}

// --- faces of different sizes in the middle of the picture --------------------------------------
const sizes = {};
for (const width of [300, 160, 130, 112, 84, 60, 40, 20, 10, 6]) {
  const r = run(() => faceAt(360, 640, width), 80);
  const last = r.log[r.log.length - 1];
  sizes[width] = { foundAfter: firstFound(r.log), foundIn: last[1] ? last[0] : null, lost: firstFound(r.log) < 0 ? null : lostAfterFound(r.log),
    wholeOnly: finds(faceAt(360, 640, width), null), notes: r.notes };
}

// --- a small face anywhere in the picture: the sweep finds it, without aiming ---------------------
const anywhere = {};
for (const [name, cx, cy, width] of [["lowLeft", 150, 1000, 30], ["topRight", 640, 80, 40], ["corner", 30, 1245, 24], ["midRight", 600, 640, 60]]) {
  const r = run(() => faceAt(cx, cy, width), 400);
  anywhere[name] = { foundAfter: firstFound(r.log), lost: firstFound(r.log) < 0 ? null : lostAfterFound(r.log), in: r.search.current };
}
// --- ... a very small one only where the owner points (a tap on the preview) ----------------------
const tinyFace = () => faceAt(150, 1000, 12);
const pointed = run(tinyFace, 600, { at: { 400: (s) => s.aimTo({ x: 160, y: 990 }) } });
const pointing = { before: pointed.log.slice(0, 400).filter(([, f]) => f).length, foundAfter: firstFound(pointed.log) - 400,
  lost: lostAfterFound(pointed.log), in: pointed.search.current, placesAtSpot: sidesOf(pointed.search.windows), sweepWhilePointed: pointed.search.sweep.length,
  note: pointed.notes[0]?.[1] };
// Pointed at a place where nobody is (the person walked on: seen in a real telephoto take), and a
// face elsewhere that the usual search finds: for WIDEN_AFTER_FRAMES only the spot is looked at, then the rest of
// the picture too, and the face found there ends the pointing.
const movedOn = (() => {
  const search = new FaceSearch();
  search.window(W, H);
  search.aimTo({ x: 160, y: 990 });
  const elsewhere = () => faceAt(600, 300, 60);
  const narrow = run(elsewhere, WIDEN_AFTER_FRAMES - 1, { search });
  const before = { found: narrow.log.filter(([, f]) => f).length, widened: search.widened, sweep: search.sweep.length, letGo: search.takeLetGo() };
  const wide = run(elsewhere, 400, { search });
  return { before, foundAfter: firstFound(wide.log), pointedNow: !!search.spot, widenedNow: search.widened, letGo: search.takeLetGo(), letGoAgain: search.takeLetGo(),
    sweepNow: search.sweep.length };
})();
// Pointed at a tiny face that is not seen for a while (it turned away) and then shows again in the same place:
// the search widens meanwhile, finds it at the spot, and the pointing stays.
const cameBack = (() => {
  const search = new FaceSearch();
  search.window(W, H);
  search.aimTo({ x: 160, y: 990 });
  const away = run(() => null, WIDEN_AFTER_FRAMES + 60, { search });
  const widenedMeanwhile = search.widened;
  // (the spot's smallest square: the only place a face of 12 px can be found in)
  const smallestAtSpot = Math.min(...sidesOf(searchWindows(W, H, { x: 160, y: 990 })).filter(Boolean));
  const stillLooksAtSpot = away.log.slice(WIDEN_AFTER_FRAMES).filter(([side]) => side === smallestAtSpot).length >= 2;
  const back = run(tinyFace, 200, { search });
  return { widenedMeanwhile, stillLooksAtSpot, foundAfter: firstFound(back.log), pointedNow: !!search.spot, widenedNow: search.widened, letGo: search.takeLetGo(),
    lost: lostAfterFound(back.log) };
})();
// Something large in the middle that the mesh takes for a face, and the real, small face elsewhere: the search
// follows the wrong one until the owner points at the real one.
const both = () => [faceAt(360, 640, 200), faceAt(100, 150, 20)];
const wrong = run(both, 60, { at: { 30: (s) => s.aimTo({ x: 105, y: 145 }) } });
const widthOf = (search) => Math.round(search.followed?.width ?? 0);
const wrongNow = widthOf(wrong.search);
// "Look everywhere" afterwards: back to the usual round, which starts with the whole picture.
const everywhere = run(both, 60, { search: wrong.search, at: { 20: (s) => s.aimTo(null) } });

// --- found in the whole picture: nothing changes, ever -----------------------------------------
const large = run(() => faceAt(200, 300, 260), 100);

// --- found in a cut-out, then walking sideways out of it: the cut-out is laid afresh ------------
const walking = run((i) => faceAt(360 + Math.max(0, i - 30) * 1.5, 640, 60), 150);
// --- ... and into the corner of the picture (the cut-out cannot go further): no shaking ----------
const corner = run((i) => faceAt(Math.min(690, 360 + Math.max(0, i - 20) * 3), Math.min(1240, 640 + Math.max(0, i - 20) * 5), 50), 400);

// --- coming closer while in a cut-out: back to the whole picture ---------------------------------
const closer = run((i) => faceAt(360, 640, 60 + Math.max(0, i - 30) * 2), 200);

// --- lost for a moment (a blink of the mesh): the place where it was is tried first ---------------
// (A face 140 px wide at (500, 300) is found in the whole picture; after the loss the square around it comes first.)
const blink = run((i) => (i >= 40 && i < 40 + HOLD_FRAMES + 1 ? null : faceAt(500, 300, 140)), 80);
// --- lost for good: after the square around where it was, the round starts with the whole picture --
const gone = run((i) => (i < 20 ? faceAt(500, 300, 140) : null), 20 + 2 * HOLD_FRAMES + 2 * FRAMES_EACH);

// --- a larger camera picture: the same far face, three times the pixels ---------------------------
const big = run(() => faceAt(1080, 1920, 84, 2160, 3840), 80, { w: 2160, h: 3840 });

// --- the picture changes size (another camera): everything starts afresh --------------------------
const resized = new FaceSearch();
run(() => faceAt(360, 640, 60), 40, { search: resized });
resized.aimTo({ x: 100, y: 100 });
const beforeResize = { current: resized.current, spot: resized.spot };
const afterResize = { current: resized.window(1080, 1920), spot: resized.spot };

// --- the mesh feed: which picture the model is shown ------------------------------------------------
const calls = [];
const drawn = [];
const landmarker = { detectForVideo: (source, t) => { calls.push([source.kind, source.width ?? null, source.height ?? null, t]); return { faceLandmarks: [[{ x: 0.5, y: 0.5, z: 0.1 }]] }; } };
const makeCanvas = () => ({ kind: "cut", width: 0, height: 0, getContext() { const c = this; return { drawImage: (source, ...a) => drawn.push([source.kind, ...a, c.width, c.height]) }; } });
const feed = new MeshFeed({ tracker: { landmarker, delegate: "GPU" }, video: { kind: "video" }, frameCanvas: { kind: "frame", width: W, height: H }, makeCanvas });
const viaWhole = feed.detect("video", W, H, 1, null).faceLandmarks[0][0];
const viaCut = feed.detect("video", W, H, 2, { x: 180, y: 460, side: 360 }).faceLandmarks[0][0];
const viaCutAgain = feed.detect("video", W, H, 3, { x: 0, y: 280, side: 720 }).faceLandmarks[0][0];
const otherFeed = feed.detect("canvas", W, H, 4, { x: 180, y: 460, side: 360 }).faceLandmarks[0][0]; // the comparing feeds take no cut-out

console.log(JSON.stringify({
  constants: { MIN_SIDE, FRAMES_EACH, HOLD_FRAMES, SWEEP_EACH, SWEEP_PER_ROUND },
  windows, sweeps,
  mapped: cutOutResult.faceLandmarks[0], untouched: untouched.faceLandmarks[0], noFace: noFace.faceLandmarks,
  empty: { sides: empty.log.map(([side]) => side), notes: empty.notes, aimAt: empty.search.aimAt(), roundFrames, allSweptAt },
  sizes, anywhere, pointing,
  wrong: { before: wrong.log.slice(0, 30), after: wrong.log.slice(30, 34), following: wrongNow, lostAfterPointing: wrong.log.slice(30).filter(([, f]) => !f).length },
  everywhere: { at20: everywhere.log[20], following: widthOf(everywhere.search) },
  movedOn, cameBack, widenAfter: WIDEN_AFTER_FRAMES,
  large: { places: [...new Set(large.log.map(([side]) => side))], found: large.log.filter(([, f]) => f).length, notes: large.notes },
  walking: { lost: lostAfterFound(walking.log), notes: walking.notes.map(([i, n]) => [i, n.found_in, n.next]), lastFound: walking.log[walking.log.length - 1][1] },
  corner: { notes: corner.notes.length, notesAfterArriving: corner.notes.filter(([i]) => i > 160).length, lost: lostAfterFound(corner.log), window: corner.search.current },
  closer: { last: closer.log[closer.log.length - 1], notes: closer.notes.map(([i, n]) => [i, n.found_in?.side ?? 0, n.next?.side ?? 0]), lost: lostAfterFound(closer.log) },
  blink: { log: blink.log.slice(38, 56), notes: blink.notes.map(([i, n]) => [i, n.found_in, n.next]) },
  gone: gone.log.slice(18),
  big: { foundAfter: firstFound(big.log), foundIn: big.log[big.log.length - 1] },
  resized: { before: beforeResize, after: afterResize, tried: sidesOf(resized.windows) },
  feed: { calls, drawn, viaWhole, viaCut, viaCutAgain, otherFeed },
}));
