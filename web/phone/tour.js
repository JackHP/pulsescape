// An automatic run through the page's modes, for measuring what each one costs.
//
// Open the page with ?tour (60 s per mode) or ?tour=45 (seconds per mode) and tap Start. Once
// the camera has settled, the page goes through the modes below by itself, a fixed time each,
// and says on screen where it is. With a PC connected, the recording then holds every mode's
// cost one after the other, from one sitting, and `pulsescape timing <recording>` prints one
// block per mode (the "loop_cost" reports carry what was drawn and whether the phone's own
// maths ran: cost.js).
//
// There are two sets of modes:
//   ?tour        what is drawn over the picture, and whether the phone's own pulse maths runs;
//   ?tour=mesh   how the face mesh is given its picture (meshfeed.js), nothing drawn. The
//                usual way runs first AND last: a phone warms up over the minutes, and the
//                difference between those two says how much of any change is just that.
// Seconds per mode can be added to either: ?tour=45, ?tour=mesh,45.
export const MODES = [
  { view: "dots", maths: true, name: "dots and outlines" },
  { view: "plain", maths: true, name: "nothing drawn" },
  { view: "pulse", maths: true, name: "pulse view" },
  { view: "plain", maths: false, name: "nothing drawn, the phone's own maths off" },
];
export const MESH_MODES = [
  { view: "plain", maths: true, mesh: "video", name: "the mesh given the camera picture directly" },
  { view: "plain", maths: true, mesh: "canvas", name: "the mesh given our copy of the picture" },
  { view: "plain", maths: true, mesh: "half", name: "the mesh given a half-size picture" },
  { view: "plain", maths: true, mesh: "cpu", name: "the mesh on the processor" },
  { view: "plain", maths: true, mesh: "video", name: "the mesh given the camera picture directly, once more", again: true },
];
export const SETS = { modes: MODES, mesh: MESH_MODES };
export const DEFAULT_SECONDS = 60;
export const SHORTEST_SECONDS = 3; // the cost is reported once a second: fewer seconds per mode say nothing

/**
 * The modes this page can run: no pulse view without skin regions (?regions=0), no "maths on"
 * when the phone's own maths is switched off (?local=0), and only the ways of feeding the mesh
 * that could be made ready (meshes: from MeshFeed.prepare(); null = don't ask). Modes that end
 * up the same are run once, except one marked "again" (a repeat on purpose).
 * A mode's "mesh" is null when it leaves the mesh as the page has it.
 */
export function modesFor({ regions = true, maths = true, meshes = null } = {}, modes = MODES) {
  const seen = new Set();
  const out = [];
  for (const mode of modes) {
    if (mode.view === "pulse" && !regions) continue;
    const mesh = mode.mesh ?? null;
    if (mesh && meshes && !meshes.includes(mesh)) continue;
    const on = mode.maths && maths;
    const key = `${mode.view}|${on}|${mesh}`;
    if (seen.has(key) && !mode.again) continue;
    seen.add(key);
    out.push({ view: mode.view, maths: on, mesh, name: mode.name });
  }
  // A repeat with nothing in between says nothing.
  return out.filter((mode, i) => i === 0 || `${mode.view}|${mode.maths}|${mode.mesh}` !== `${out[i - 1].view}|${out[i - 1].maths}|${out[i - 1].mesh}`);
}

/** The pieces of the page's ?tour option ("mesh,45" -> ["mesh", "45"]). */
function pieces(option) {
  return String(option).split(",").map((piece) => piece.trim()).filter(Boolean);
}

/** Seconds per mode from the page's ?tour option: null = no tour asked for. */
export function secondsFrom(option) {
  if (option === null || option === undefined) return null;
  const seconds = pieces(option).map(Number).find((n) => n > 0);
  if (!seconds) return DEFAULT_SECONDS; // "?tour" alone, no number, or something unreadable
  return Math.max(SHORTEST_SECONDS, seconds);
}

/** Which set of modes the page's ?tour option names: a key of SETS ("modes" when it names none). */
export function setFrom(option) {
  if (option === null || option === undefined) return "modes";
  return pieces(option).find((piece) => piece !== "modes" && Object.hasOwn(SETS, piece)) ?? "modes";
}

export class Tour {
  /** modes: from modesFor(); secondsEach: how long each one runs. */
  constructor(modes, secondsEach = DEFAULT_SECONDS) {
    this.modes = modes;
    this.secondsEach = secondsEach;
    this.index = -1; // -1 = not begun; modes.length = finished
    this.since = null;
  }

  get running() {
    return this.index >= 0 && this.index < this.modes.length;
  }

  get finished() {
    return this.index >= this.modes.length;
  }

  /**
   * Call about once a second with the clock in ms. Returns the mode to switch to NOW, or null
   * when nothing changes. After the last mode it returns the first one once more (the page
   * goes back to how it began) and the tour is finished.
   */
  tick(nowMs) {
    if (this.finished || !this.modes.length) return null;
    if (this.index < 0) {
      this.index = 0;
      this.since = nowMs;
      return this.modes[0];
    }
    if (nowMs - this.since < this.secondsEach * 1000) return null;
    this.index++;
    this.since = nowMs;
    return this.finished ? this.modes[0] : this.modes[this.index];
  }

  /** One line for the screen. */
  text(nowMs) {
    if (this.finished) {
      return `Automatic run finished: ${this.modes.length} modes, ${this.secondsEach} s each. You can stop now.`;
    }
    if (!this.running) return "Automatic run: starts when the camera has settled. Hold still, face in view.";
    const left = Math.max(0, Math.ceil(this.secondsEach - (nowMs - this.since) / 1000));
    const after = this.modes.length - this.index - 1;
    return `Automatic run: mode ${this.index + 1} of ${this.modes.length} (${this.modes[this.index].name}), ${left} s left` +
      (after ? `, then ${after} more` : ", the last one");
  }
}
