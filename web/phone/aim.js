// Aiming aid: how steadily is the camera held on the face?
//
// Why: the pulse is a colour change of about a thousandth. When the face
// slides around in the picture, every area of skin being measured slides
// over slightly different skin, and that changes its colour by more than
// the pulse does. On the first recordings the pulse was
// found whenever the face moved less than about 0.15% of its own width
// from one frame to the next (phone propped up), and never above about
// 0.7% (phone in the hand). This meter shows which side of that you are on,
// while you aim, on the screen you are looking at.
//
// "Speed" below always means: how far the middle of the face moved since
// the previous frame, as a percentage of the face's width, scaled to a
// frame time of 1/30 s (so a dropped frame doesn't look like a jerk).

export const STEADY_BELOW = 0.3; // % of face width per frame: at or below this, measuring works
export const SHAKY_ABOVE = 0.7; // above this, it didn't on any recording so far
const SPEED_FRAMES = 30; // the speed shown is the middle value of the last second...
// The "wander" window (the phone's new panel) draws the face's travel over the last second
// inside a square. The square is as wide as a face drifting at the steady limit would get in
// that second: 0.3% of its width a frame x 30 frames = 9% of its width (so +-4.5%). A trace
// that stays well inside the square is a face held steadily enough to measure.
export const WANDER_HALF = (STEADY_BELOW * SPEED_FRAMES) / 2; // % of the face's width, from the middle to an edge
const FOUND_FRAMES = 60; // ...and "face found" is the share of the last two seconds
const FRAME_MS = 1000 / 30;
// Two mesh points at the sides of the face (by the ears): the distance between them is "the face's width".
const SIDE_A = 234;
const SIDE_B = 454;

export class AimMeter {
  constructor() {
    this.reset();
  }

  reset() {
    this.speeds = [];
    this.found = [];
    this.prev = null; // {x, y, t} of the face's middle in the previous frame
    this.width = NaN;
    this.trail = []; // the face's middle over the last second, in pixels: [x, y] per frame
    this.box = null; // where the face is in the picture: {left, right, top, bottom} as fractions of it
  }

  /**
   * Feed one frame. landmarks: the mesh points as x, y, z repeated, x and y
   * as fractions of the picture (or null when no face was found);
   * width, height: the picture's size in pixels; tMs: the frame's time.
   */
  update(landmarks, width, height, tMs) {
    this.found.push(landmarks ? 1 : 0);
    if (this.found.length > FOUND_FRAMES) this.found.shift();
    if (!landmarks) {
      this.prev = null; // the next frame with a face has nothing to be compared with
      this.trail = [];
      this.box = null;
      return;
    }
    const n = landmarks.length / 3;
    let x = 0, y = 0;
    let left = Infinity, right = -Infinity, top = Infinity, bottom = -Infinity;
    for (let i = 0; i < n; i++) {
      const px = landmarks[3 * i];
      const py = landmarks[3 * i + 1];
      x += px;
      y += py;
      if (px < left) left = px;
      if (px > right) right = px;
      if (py < top) top = py;
      if (py > bottom) bottom = py;
    }
    this.box = { left, right, top, bottom };
    x = (x / n) * width;
    y = (y / n) * height;
    const faceWidth = Math.hypot(
      (landmarks[3 * SIDE_B] - landmarks[3 * SIDE_A]) * width,
      (landmarks[3 * SIDE_B + 1] - landmarks[3 * SIDE_A + 1]) * height
    );
    this.width = faceWidth;
    if (this.prev && faceWidth > 0) {
      const frames = Math.max(0.5, (tMs - this.prev.t) / FRAME_MS); // how many frame times passed
      const moved = Math.hypot(x - this.prev.x, y - this.prev.y);
      this.speeds.push((100 * moved) / faceWidth / frames);
      if (this.speeds.length > SPEED_FRAMES) this.speeds.shift();
    }
    this.prev = { x, y, t: tMs };
    this.trail.push([x, y]);
    if (this.trail.length > SPEED_FRAMES) this.trail.shift();
  }

  /**
   * The face's travel over the last second, for the wander window: points [dx, dy] in % of the
   * face's width, measured from the middle of that second's travel (so a still face is a dot
   * in the centre wherever it is in the picture). Empty without a face.
   */
  wander() {
    if (this.trail.length < 2 || !(this.width > 0)) return [];
    let mx = 0, my = 0;
    for (const [x, y] of this.trail) {
      mx += x;
      my += y;
    }
    mx /= this.trail.length;
    my /= this.trail.length;
    return this.trail.map(([x, y]) => [(100 * (x - mx)) / this.width, (100 * (y - my)) / this.width]);
  }

  /**
   * What to show:
   *   found      share of the last 2 s of frames with a face, 0..1
   *   speed      middle (median) speed of the last second, or null if unknown
   *   faceWidth  the face's width in pixels (NaN before a face was seen)
   *   verdict    "no face" | "steady" | "moving" | "shaky"
   *   steadiness 0..1 for a bar: 1 = perfectly still, 0 = at or beyond twice SHAKY_ABOVE
   */
  state() {
    const found = this.found.length ? this.found.reduce((a, b) => a + b, 0) / this.found.length : 0;
    let speed = null;
    if (this.speeds.length >= 5) {
      const sorted = [...this.speeds].sort((a, b) => a - b);
      speed = sorted[sorted.length >> 1];
    }
    let verdict = "no face";
    if (found >= 0.5 && speed !== null) verdict = speed <= STEADY_BELOW ? "steady" : speed <= SHAKY_ABOVE ? "moving" : "shaky";
    else if (found >= 0.5) verdict = "moving"; // a face, but not long enough yet to say how steady
    const steadiness = speed === null ? 0 : Math.max(0, Math.min(1, 1 - speed / (2 * SHAKY_ABOVE)));
    return { found, speed, faceWidth: this.width, verdict, steadiness };
  }
}

/** One line for under the picture. */
export function aimText(s) {
  if (s.verdict === "no face") return s.found > 0 ? `Face found in only ${(100 * s.found).toFixed(0)}% of frames` : "No face found";
  const size = Number.isFinite(s.faceWidth) ? ` · face ${s.faceWidth.toFixed(0)} px wide` : "";
  const found = s.found < 0.95 ? ` · found in ${(100 * s.found).toFixed(0)}% of frames` : "";
  const speed = s.speed === null ? "" : ` (${s.speed.toFixed(2)}% of the face per frame)`;
  const word = { steady: "Steady", moving: "Moving a little: brace the phone", shaky: "Too shaky to measure: prop the phone on something" }[s.verdict];
  return `${word}${speed}${size}${found}`;
}

/**
 * The PC's estimate (hub.estimate_for_phone), as words for the phone.
 * estimate: the last "estimate" message or null; ageMs: how old it is.
 * Never a bare number without its quality, and never an old one as current.
 */
const WORDS = {
  clear: "clear signal",
  weak: "weak signal",
  likely: "likely (followed over time)",
  "best guess": "best guess, not confirmed",
};

export function estimateText(estimate, ageMs, where = "from the PC") {
  // where: who worked it out, "from the PC" or "on this phone" (the phone's own maths, local.js).
  const lead = `Estimated heart rate (experimental, ${where}): `;
  if (!estimate || ageMs > 3000) return `${lead}–`;
  // The PC always gives its best rate with a word for how sure it is. "likely" and "best guess" come from following the rate over time
  // and can appear while the 10 s reading is still collecting or is blanked by movement.
  if (estimate.bpm != null && WORDS[estimate.clarity]) {
    const doubt = estimate.clarity === "best guess" && estimate.why ? `: ${estimate.why}` : "";
    return `${lead}about ${Number(estimate.bpm).toFixed(0)} a minute · ${WORDS[estimate.clarity]}${doubt}`;
  }
  if (estimate.status === "warming_up") {
    return `${lead}collecting… ${Number(estimate.seconds ?? 0).toFixed(0)} of ${Number(estimate.needed ?? 0).toFixed(0)} s`;
  }
  if (estimate.status !== "ok") return `${lead}no frames arriving`;
  if (estimate.bpm == null) {
    const why = {
      face_lost: "face not found", gaps: "too many frames without a face", jump: "the light or the picture jumped",
      no_signal: "no signal",
    }[estimate.problem] ?? "no estimate";
    return `${lead}none (${why})`;
  }
  // Only a source without skin regions gets here with a rate: nothing follows it over time,
  // so an unclear 10 s reading stays without a number.
  return `${lead}no clear pulse yet (${estimate.why ?? "more noise than pulse"})`;
}
