// How the face mesh is given each frame's picture.
//
// On the iPhone this was built on, the face mesh (MediaPipe) took 12.4 of the 14.6 ms a frame
// cost. That time holds three things the page's stopwatch
// cannot tell apart: handing the picture to the graphics chip, running the model, and waiting
// for the answer. So this module can call the mesh in four ways:
//
//   video   the camera picture directly: THE USUAL WAY;
//   canvas  our own copy of the frame (the way it was before);
//   half    a half-size picture (a quarter of the pixels to hand over);
//   cpu     our copy, with the model run on the processor instead of the graphics chip.
//
// Measured on the iPhone (the automatic run ?tour=mesh, 60 s each, mesh time per frame):
// canvas 12.6 ms, video 10.5, half 13.3, cpu 13.4, canvas again 12.5. A face was found in
// every frame each way and the points trembled the same (0.03 px a frame). So "video" saves
// 2 ms of every frame for nothing. The likely reason: our copy lives in ordinary memory, and
// handing it to the graphics chip means sending 3.7 MB there each frame, which the camera
// picture does not need. A smaller picture does not help (making it costs more than it
// saves), and the processor is about as fast as the graphics chip, no faster.
//
// Only the mesh's INPUT changes. The colours are averaged from our full-size copy in every
// case, and the mesh's points are fractions of the picture (0..1), so they mean the same
// whatever picture they were found in. The copy is taken first and the mesh looks at the
// camera straight after, within the same frame's callback, so both see the same frame.
//
// Choose another way with ?mesh=canvas (etc.) on the page; the automatic run ?tour=mesh goes
// through all of them (tour.js).
//
// The usual way ("video") can also be told to show the mesh only a square cut-out of the
// picture: that is how a face far away is found (farface.js says why, and which cut-out).
import { mapBack } from "./farface.js";

export const FEEDS = ["video", "canvas", "half", "cpu"];
export const USUAL_FEED = "video";

/** The page's ?mesh option: one of FEEDS, the usual one when absent or unknown. */
export function feedFrom(option) {
  return FEEDS.includes(option) ? option : USUAL_FEED;
}

export class MeshFeed {
  /**
   * tracker: from createTracker() ({ landmarker, delegate, makeCpu }); video: the camera's
   * <video>; frameCanvas: our full-size copy of the current frame; makeCanvas: makes the small
   * canvas for "half" (replaceable in tests).
   */
  constructor({ tracker, video, frameCanvas, makeCanvas = () => document.createElement("canvas") }) {
    this.tracker = tracker;
    this.video = video;
    this.frameCanvas = frameCanvas;
    this.makeCanvas = makeCanvas;
    this.cpu = null; // a second copy of the model, on the processor (made by prepare())
    this.small = null;
    this.smallCtx = null;
    this.cut = null; // the cut-out for a far face (farface.js)
    this.cutCtx = null;
  }

  /**
   * Get ready for these feeds (making the processor's copy of the model takes a moment, so it
   * is done before measuring, not inside a measured second). Returns the feeds that can run.
   */
  async prepare(feeds) {
    const can = [];
    for (const feed of new Set(feeds)) {
      if (feed === "cpu") {
        // If the page's own model already runs on the processor, "cpu" would be "canvas" again.
        if (this.tracker.delegate === "CPU") continue;
        try {
          this.cpu ??= await this.tracker.makeCpu();
        } catch (err) {
          console.warn("the face mesh could not be started on the processor:", err);
          continue;
        }
      }
      if (FEEDS.includes(feed)) can.push(feed);
    }
    return can;
  }

  /**
   * Find the face in the current frame (w x h), fed the given way. Returns MediaPipe's result.
   * win ({ x, y, side } in pixels, or null): with the usual feed, show the mesh only this square
   * of the camera picture, pixel for pixel; the points come back as fractions of the WHOLE
   * picture all the same (farface.js).
   */
  detect(feed, w, h, timestampMs, win = null) {
    if (win && !FEEDS.slice(1).includes(feed)) {
      if (!this.cut) {
        this.cut = this.makeCanvas();
        this.cutCtx = this.cut.getContext("2d");
      }
      if (this.cut.width !== win.side || this.cut.height !== win.side) this.cut.width = this.cut.height = win.side;
      this.cutCtx.drawImage(this.video, win.x, win.y, win.side, win.side, 0, 0, win.side, win.side);
      return mapBack(this.tracker.landmarker.detectForVideo(this.cut, timestampMs), win, w, h);
    }
    if (feed === "canvas") return this.tracker.landmarker.detectForVideo(this.frameCanvas, timestampMs);
    if (feed === "half") {
      const sw = Math.max(1, w >> 1);
      const sh = Math.max(1, h >> 1);
      if (!this.small) {
        this.small = this.makeCanvas();
        this.smallCtx = this.small.getContext("2d");
      }
      if (this.small.width !== sw || this.small.height !== sh) {
        this.small.width = sw;
        this.small.height = sh;
      }
      this.smallCtx.drawImage(this.video, 0, 0, sw, sh);
      return this.tracker.landmarker.detectForVideo(this.small, timestampMs);
    }
    if (feed === "cpu" && this.cpu) return this.cpu.detectForVideo(this.frameCanvas, timestampMs);
    return this.tracker.landmarker.detectForVideo(this.video, timestampMs); // "video", and anything unknown
  }

  /** Give back what was made (the models hold memory on the graphics chip). */
  close() {
    this.cpu?.close?.();
    this.cpu = null;
    this.small = this.smallCtx = null;
    this.cut = this.cutCtx = null;
  }
}
