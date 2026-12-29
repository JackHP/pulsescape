// A face far away: where the face finder is made to look.
//
// The face mesh (MediaPipe) works in two steps. First a FINDER looks at the picture it is
// given, shrunk to 128 x 128 pixels whatever its size, and says roughly where a face is. Then
// the 478 points are placed on a sharp cut-out around that place. A face far away is lost in
// the first step: of a 720 x 1280 picture, shrunk to fit 128, a face 112 pixels wide (about 30
// m at zoom 10, still found) is 11 pixels, and one of 84 pixels (about 40 m) is 8: too small
// for the finder, however clear the face is in the camera's picture. A larger camera picture
// alone changes nothing there: it is shrunk to the same 128.
//
// So when the finder sees no face in the whole picture, it is given a square CUT-OUT of the
// picture instead ("window" below), pixel for pixel. The points come back as fractions of the
// cut-out and are shifted back to fractions of the whole picture (mapBack), so everything
// after the mesh is as before: the colours are read from the full picture, the regions sit
// where they always sat.
//
// Measured with the real model (experiments/far_face.mjs): the finder finds a face that is at
// least about a TENTH of the side of the picture it is shown, whatever that side is: 40 px in a
// 360 px cut-out, 13 px in 128, 8 px in 64. Enlarging a cut-out first changes nothing, nor does
// a lower confidence threshold. What does limit it is sharpness: softened by 1 pixel, a face
// under about 15 px is no longer found; by 2 pixels, under about 23 px. So the cut-outs go down
// to MIN_SIDE = 64 pixels, and beyond that only a sharper or larger camera picture helps (the
// LARGEST picture size gives the cut-outs the most real pixels of the face).
//
// What this module decides, frame by frame (FaceSearch):
//   - No face: look, in turn,
//       1. at the whole picture, then at squares around the middle, each half the side of the
//          one before, down to MIN_SIDE; then at the largest square at each end of the picture;
//       2. at a few of the squares of a quarter of the picture's width that cover the whole
//          picture, overlapping by half, nearest the middle first ("sweep"): so a small face
//          anywhere in the picture is found within a few seconds, without aiming;
//     round and round. A face smaller than the sweep finds (under about 3% of the picture's
//     width) must be in the smallest middle square, or be pointed at: aimTo(x, y), a tap on
//     the preview, makes the search look only there, at every size. When nothing has been seen
//     there for WIDEN_AFTER_FRAMES (the person walked on, or the tap missed), the rest of the
//     picture is looked at as well; a face then found away from the spot ends the pointing
//     (the tap no longer says where the face is), one found at the spot narrows it again.
//   - Face found in the whole picture: nothing changes (exactly as before this module).
//   - Face found in a cut-out: the cut-out stays where it is, because the mesh follows a face
//     from frame to frame by where it was in the LAST picture it was given. Only when the face
//     nears the cut-out's edge (it moved, or came closer and grew), the cut-out is laid
//     around the face afresh, or the whole picture is used again if the face is now large
//     enough for that (the mesh may then need a frame or two to find it again).
//   - Face lost: a few more frames in the same place, then a square around where it was, then
//     the round from its beginning.
//
// One thing is NOT shifted back: the head-pose matrix MediaPipe gives with the points. With a
// cut-out it describes the head as seen by a camera whose whole picture is the cut-out. The
// recording says when a cut-out was in use ("mesh_window" messages).

export const MIN_SIDE = 64; // no cut-out smaller than this (pixels): the finder found faces of 8 px in it
export const FRAMES_EACH = 2; // frames without a face before the next of the middle places is tried
export const HOLD_FRAMES = 4; // ... and where a face was being followed until just now
export const SWEEP_EACH = 1; // frames for each square of the sweep
export const SWEEP_PER_ROUND = 14; // squares of the sweep looked at between two goes at the middle places
export const WIDEN_AFTER_FRAMES = 240; // frames without a face at a pointed spot (about 8 s) before the rest of the picture is looked at too
const SWEEP_SHARE = 4; // a sweep square's side: the picture's shorter side over this
const FINDER_PX = 128; // the finder's own picture is this many pixels a side
const FACE_SHARE = 0.25; // a cut-out laid around a face: the face is this share of its side
const EASY_IN_WHOLE_PX = 20; // a face this wide in the finder's shrunk whole picture needs no cut-out
const NEAR_EDGE = 0.08; // "near the edge": closer than this share of the cut-out's side

/** The square of this side around (cx, cy), moved to lie inside the picture. Whole pixels. */
function centred(cx, cy, side, w, h) {
  side = Math.round(Math.min(side, w, h));
  return {
    x: Math.round(Math.min(Math.max(cx - side / 2, 0), w - side)),
    y: Math.round(Math.min(Math.max(cy - side / 2, 0), h - side)),
    side,
  };
}

const same = (a, b) => (a === null || b === null ? a === b : a.x === b.x && a.y === b.y && a.side === b.side);

/**
 * The places looked at, in their order. Usually: null (the whole picture), then squares around
 * the middle, each half the side of the one before, never under MIN_SIDE, then the largest
 * square at both ends of the picture (top and bottom when it is upright).
 * With a spot the owner pointed at: the squares around the spot, the SMALLEST first (so the
 * face at the spot is found before anything else in a larger square), the whole picture last.
 */
export function searchWindows(w, h, spot = null) {
  const squares = [];
  const largest = Math.min(w, h);
  const [cx, cy] = spot ? [spot.x, spot.y] : [w / 2, h / 2];
  for (let side = largest; side >= MIN_SIDE; side = Math.floor(side / 2)) {
    const win = centred(cx, cy, side, w, h);
    if (!squares.some((other) => same(other, win))) squares.push(win);
  }
  if (spot) return [...squares.reverse(), null];
  if (largest >= MIN_SIDE && Math.max(w, h) > 1.2 * largest) {
    squares.push(centred(0, 0, largest, w, h), centred(w, h, largest, w, h));
  }
  return [null, ...squares];
}

/** The squares of the sweep: a quarter of the shorter side each, overlapping by half, covering the picture; nearest the middle first. */
export function sweepWindows(w, h) {
  const side = Math.round(Math.min(w, h) / SWEEP_SHARE);
  if (side < MIN_SIDE) return [];
  const along = (length) => {
    const starts = [];
    for (let at = 0; at < length - side; at += side / 2) starts.push(Math.round(at));
    starts.push(length - side);
    return starts;
  };
  const tiles = [];
  for (const y of along(h)) for (const x of along(w)) tiles.push({ x, y, side });
  const far = (t) => Math.hypot(t.x + side / 2 - w / 2, t.y + side / 2 - h / 2);
  return tiles.sort((a, b) => far(a) - far(b));
}

/** The box around a face's points (fractions of the picture), in pixels: centre and width. */
export function faceBox(face, w, h) {
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
  for (const p of face) {
    if (p.x < x0) x0 = p.x;
    if (p.x > x1) x1 = p.x;
    if (p.y < y0) y0 = p.y;
    if (p.y > y1) y1 = p.y;
  }
  return { x0: x0 * w, x1: x1 * w, y0: y0 * h, y1: y1 * h, cx: ((x0 + x1) / 2) * w, cy: ((y0 + y1) / 2) * h, width: (x1 - x0) * w };
}

/** The place to look for a face of this box: the whole picture (null) if it is large enough there, else a square around it. */
export function windowFor(box, w, h) {
  if ((box.width * FINDER_PX) / Math.max(w, h) >= EASY_IN_WHOLE_PX) return null;
  return centred(box.cx, box.cy, Math.max(MIN_SIDE, box.width / FACE_SHARE), w, h);
}

/**
 * MediaPipe's points, found in a cut-out, as fractions of the whole picture (changed in place).
 * x and y: shifted and scaled. z (depth) is in the same unit as x, so it is scaled like x.
 */
export function mapBack(result, win, w, h) {
  if (!win) return result;
  const sx = win.side / w;
  const sy = win.side / h;
  for (const face of result.faceLandmarks ?? []) {
    for (const p of face) {
      p.x = win.x / w + p.x * sx;
      p.y = win.y / h + p.y * sy;
      p.z *= sx;
    }
  }
  return result;
}

export class FaceSearch {
  constructor() {
    this.reset();
  }

  /** Forget everything (a new camera, a new picture size), also where the owner pointed. */
  reset() {
    this.w = this.h = 0;
    this.spot = null; // where the owner pointed (pixels of the picture), or null: look everywhere
    this.letGo = false; // the pointing was ended by the search itself (takeLetGo)
    this.begin();
  }

  /** Start looking afresh in the picture as it is (its size, the spot pointed at). */
  begin() {
    this.widened = false; // pointed at a spot and nothing there for a while: the rest of the picture too
    this.spotMissed = 0; // frames without a face since the spot was pointed at, or a face was last seen
    this.places();
    this.sweepAt = 0;
    this.current = this.windows[0]; // where the finder looks now: null = the whole picture
    this.framesHere = FRAMES_EACH; // frames without a face before moving on from here
    this.missed = 0; // frames without a face in a row, in the current place
    this.followed = null; // the box of the face being followed (until it has been missed for a while)
    this.found = false;
    this.reported = undefined; // the place last told to the recording
    this.restart();
    this.at = 1; // (the round's first place is where it starts: this.current)
  }

  /** The places of the round: from the spot pointed at (if any), and whether the search has widened. */
  places() {
    const { w, h } = this;
    const usual = w ? searchWindows(w, h, null) : [null]; // the whole picture, then the middle places
    if (!w || !this.spot) {
      this.windows = usual;
      this.sweep = w ? sweepWindows(w, h) : []; // the squares covering the picture
      return;
    }
    const atSpot = searchWindows(w, h, this.spot); // the squares at the spot, smallest first; the whole picture last
    this.windows = this.widened ? [...atSpot, ...usual.filter((win) => !atSpot.some((other) => same(other, win)))] : atSpot;
    this.sweep = this.widened ? sweepWindows(w, h) : [];
  }

  /** The round from its beginning. */
  restart() {
    this.at = 0; // the place of this.windows that comes next
    this.swept = 0; // sweep squares looked at since the middle places
  }

  /** The next place of the round, and how many frames it gets. */
  next() {
    if (this.at < this.windows.length) return { win: this.windows[this.at++], frames: FRAMES_EACH };
    if (this.sweep.length && this.swept < SWEEP_PER_ROUND) {
      this.swept++;
      const win = this.sweep[this.sweepAt];
      this.sweepAt = (this.sweepAt + 1) % this.sweep.length;
      return { win, frames: SWEEP_EACH };
    }
    this.restart();
    return { win: this.windows[this.at++], frames: FRAMES_EACH };
  }

  /** Where the finder is to look in this frame of w x h pixels: null (the whole picture) or { x, y, side }. */
  window(w, h) {
    if (w !== this.w || h !== this.h) {
      this.reset();
      this.w = w;
      this.h = h;
      this.begin();
    }
    return this.current;
  }

  /**
   * The owner points at the face ({ x, y } in pixels of the picture): look only there, at every
   * size, and at once, also if another "face" is being followed. aimTo(null): everywhere again.
   */
  aimTo(spot) {
    this.spot = spot ? { x: spot.x, y: spot.y } : null;
    this.letGo = false;
    this.begin();
  }

  /** Did the search end the pointing by itself since this was last asked? (The page then says so, and tells the recording.) */
  takeLetGo() {
    const yes = this.letGo;
    this.letGo = false;
    return yes;
  }

  /** The smallest square that is looked at, at the spot or in the middle: where a very small face must be (drawn on the preview). */
  aimAt() {
    return this.windows.reduce((least, win) => (win && (!least || win.side < least.side) ? win : least), null);
  }

  /**
   * After the mesh has looked: `face` is its points as fractions of the WHOLE picture, or null.
   * Decides where to look next. Returns a note for the recording when a face was found in
   * another place than last noted (or the cut-out was laid afresh), else null.
   */
  saw(face) {
    const { w, h } = this;
    if (!face) {
      this.found = false;
      if (this.spot && !this.widened && ++this.spotMissed >= WIDEN_AFTER_FRAMES) {
        // Nothing at the spot for a while: the spot's squares still come first in every round,
        // then the rest of the picture as when nothing was pointed at.
        this.widened = true;
        this.places();
        this.restart();
      }
      if (++this.missed < this.framesHere) return null;
      this.missed = 0;
      if (this.followed) {
        // Followed until just now and not seen for a few frames: first a square around where it
        // was (unless that is where the finder was looking anyway), then the round from its start.
        const remembered = windowFor(this.followed, w, h);
        this.followed = null;
        this.restart();
        if (!same(remembered, this.current)) {
          this.current = remembered;
          this.framesHere = HOLD_FRAMES;
          return null;
        }
      }
      const place = this.next();
      this.current = place.win;
      this.framesHere = place.frames;
      return null;
    }
    const box = faceBox(face, w, h);
    if (this.spot) {
      this.spotMissed = 0;
      if (this.widened) {
        // Found after the search had widened. At the spot: all is as pointed, narrow again. Away
        // from it: the tap no longer says where the face is, so the pointing ends.
        const atSpot = Math.hypot(box.cx - this.spot.x, box.cy - this.spot.y) <= Math.max(MIN_SIDE, 2 * box.width);
        if (!atSpot) {
          this.spot = null;
          this.letGo = true;
        }
        this.widened = false;
        this.places();
      }
    }
    this.found = true;
    this.missed = 0;
    this.followed = box;
    this.framesHere = HOLD_FRAMES;
    const foundIn = this.current;
    if (foundIn) {
      const edge = NEAR_EDGE * foundIn.side;
      const nearEdge = box.x0 - foundIn.x < edge || foundIn.x + foundIn.side - box.x1 < edge ||
        box.y0 - foundIn.y < edge || foundIn.y + foundIn.side - box.y1 < edge;
      if (nearEdge) {
        const better = windowFor(box, w, h);
        // Only if that is really another place (a face at the picture's edge stays near the
        // cut-out's edge whatever is done; laying it afresh every frame would only shake the mesh).
        const moved = better === null || Math.abs(better.x - foundIn.x) > edge || Math.abs(better.y - foundIn.y) > edge ||
          better.side > 1.25 * foundIn.side || better.side < 0.8 * foundIn.side;
        if (moved) this.current = better;
      }
    }
    if (this.reported !== undefined && same(this.reported, foundIn) && same(foundIn, this.current)) return null;
    this.reported = this.current;
    return { found_in: foundIn, next: this.current, picture: [w, h], face_px: Math.round(box.width), pointed: !!this.spot };
  }
}
