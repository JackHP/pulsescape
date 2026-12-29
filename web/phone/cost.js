// Where each camera frame's time goes on the phone: a stopwatch with named laps.
//
// The camera loop (main.js) does several things for every frame, one after another. To know
// which of them would be worth making faster (or cheaper for the battery), each one's time
// is added up here and reported once a second as an average per frame. With a PC connected
// the report goes into the recording (a "loop_cost" message) and `pulsescape timing` prints it.
//
// The laps, in the order they happen:
//   copy     one still copy of the camera picture, for everything below to read from
//   mesh     finding the face and its 478 points (MediaPipe)
//   shapes   working out where the patches and skin regions lie in this frame
//   read     reading the pixels of that area back from the graphics chip
//   average  averaging the colour of every patch and region
//   send     packing the numbers and handing them to the PC link and the phone's own maths
//   draw     what is drawn over the picture (the dots, or the pulse view)
//
// Two things to know when reading the numbers:
// - Safari's clock ticks in whole milliseconds, so one lap of one frame is only right to the
//   millisecond. The AVERAGE over many frames is still right: a lap of 0.3 ms shows as 1 ms on
//   about three frames in ten and as 0 on the rest.
// - The graphics chip works in the background. A lap that hands it work (copy, mesh) can
//   return before the work is done, and the wait then shows up in the next lap that needs
//   the result (mesh, read). So "read" may hold some of "copy", and the laps are best read
//   in groups.
export const LAPS = ["copy", "mesh", "shapes", "read", "average", "send", "draw"];

export class LoopCost {
  constructor(now = () => performance.now()) {
    this.now = now;
    this._fresh();
    this._at = null; // when the lap now running began; null = not inside a frame
    this._began = null;
  }

  _fresh() {
    this.frames = 0;
    this.faceFrames = 0;
    this.sums = Object.fromEntries(LAPS.map((lap) => [lap, 0]));
    this.total = 0;
    this.worst = 0;
    this.since = this.now();
  }

  /** A frame begins (at clock time `t`, default: now). */
  begin(t = this.now()) {
    this._at = this._began = t;
  }

  /** The time since the last lap (or the frame's beginning) went on `lap`. */
  lap(lap) {
    if (this._at === null) return;
    const t = this.now();
    this.sums[lap] += t - this._at;
    this._at = t;
  }

  /** The frame is done. Time not given to a lap still counts in the total. */
  end(faceFound) {
    if (this._began === null) return;
    const all = this.now() - this._began;
    this.frames++;
    if (faceFound) this.faceFrames++;
    this.total += all;
    if (all > this.worst) this.worst = all;
    this._at = this._began = null;
  }

  /**
   * The report since the last one, and start counting anew: averages per frame in ms, or
   * null when no frame was finished. `about`: what else to note (what was drawn, ...).
   */
  take(about = {}) {
    if (!this.frames) return null;
    const per = (ms) => Math.round((100 * ms) / this.frames) / 100;
    const report = {
      type: "loop_cost",
      t_ms: this.now(),
      span_ms: Math.round(this.now() - this.since),
      frames: this.frames,
      face_frames: this.faceFrames,
      ms: Object.fromEntries(LAPS.map((lap) => [lap, per(this.sums[lap])])),
      total_ms: per(this.total),
      worst_ms: Math.round(this.worst * 10) / 10,
      ...about,
    };
    this._fresh();
    return report;
  }
}
