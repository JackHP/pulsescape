// The phone's own estimate: starts the worker that runs the pulse maths on the phone
// (engine-worker.js) and keeps its latest answer. With this the page shows a heart rate
// without a PC server; with a PC connected, both work from the same frames and the PC
// records what the phone said (a "local_estimate" message) for comparing afterwards.
//
// ?local=0 on the page switches it off (the estimate then comes from the PC only).
export const UPDATE_EVERY_MS = 1000; // how often the phone works out its estimate

export class LocalEstimate {
  /** onEstimate({estimate, t_frame_ms, update_ms, guess}) is called for every new estimate. */
  constructor({ onEstimate, onProblem } = {}) {
    // { message, at, wave } like the PC's estimate in main.js; wave: the whole face's pulse over
    // the last 10 s ({fs, values}, newest last) for drawing, or null. Its newest sample is
    // about `at`: the update is worked out from the frames up to then.
    this.latest = null;
    this.updateMs = null; // how long the last update took, ms
    this.problem = null;
    // true = hand the worker no frames for now: it then works nothing out (it only updates
    // when frames came). Used by the automatic run through the modes (tour.js) to measure
    // the page with the phone's own maths off.
    this.paused = false;
    this.onEstimate = onEstimate;
    this.onProblem = onProblem;
    this.worker = null;
  }

  /** patches: how many a frame carries; regions: are skin regions measured; hello: the page's hello message. */
  start({ patches, regions, hello }) {
    try {
      this.worker = new Worker(new URL("./engine-worker.js", import.meta.url), { type: "module" });
    } catch (err) {
      this._fail(err);
      return;
    }
    this.worker.onmessage = (event) => {
      const msg = event.data;
      if (msg.type === "estimate") {
        this.latest = { message: msg.estimate, at: performance.now(), wave: msg.wave ?? null };
        this.updateMs = msg.update_ms;
        this.onEstimate?.(msg);
      } else if (msg.type === "failed") {
        this._fail(msg.error);
      }
    };
    this.worker.onerror = (event) => this._fail(event.message || "the worker stopped");
    this.worker.postMessage({ type: "start", patches, regions, hello, everyMs: UPDATE_EVERY_MS });
  }

  _fail(err) {
    this.problem = String(err?.message ?? err);
    this.worker?.terminate();
    this.worker = null;
    this.onProblem?.(this.problem);
  }

  /** One encoded frame, as sent to the PC. A copy is handed over (the original may still be queued for sending). */
  frame(buffer) {
    if (!this.worker || this.paused) return;
    const copy = buffer.slice(0);
    this.worker.postMessage({ type: "frame", buffer: copy }, [copy]);
  }

  /** Stop the worker (the page could not start after all). */
  stop() {
    this.worker?.terminate();
    this.worker = null;
  }

  /** A camera_switch message: a switch between front and rear camera starts the estimate afresh. */
  camera(message) {
    this.worker?.postMessage({ type: "camera", message });
  }
}
