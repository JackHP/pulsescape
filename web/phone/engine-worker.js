// The phone's own heart-rate estimate, worked out off the main thread.
//
// The page (main.js, through local.js) hands this worker every frame message it also sends
// to the PC: the same bytes. A worker is a second thread of the page: the pulse maths
// (web/engine/) takes a few tens of milliseconds per update, and done here it cannot make
// the camera loop skip frames. A couple of times a second it posts back the same "estimate"
// message the PC server would send (hub.estimate_for_phone), so the page shows it the same way.
//
// Messages in:   {type: "start", patches, regions (false = none measured), hello, everyMs}
//                {type: "frame", buffer}        one encoded frame (ArrayBuffer, handed over)
//                {type: "camera", message}      a camera_switch message
// Messages out:  {type: "ready"} | {type: "failed", error}
//                {type: "estimate", estimate, t_frame_ms, update_ms, guess, stages_ms, frames_ms, wave}
//                  update_ms: how long working out this estimate took; stages_ms: the same,
//                  stage by stage (live.js update()); frames_ms: the time spent taking in
//                  the frames that arrived since the last estimate; wave: the whole face's
//                  pulse over the last 10 s, for drawing ({fs, values}, newest last), or null.
//                  The wave stays on the phone: it is not part of what is sent to the PC.
//
// Estimates from an experimental setup; nothing here is a medical measurement.
import { estimateForPhone, LiveEngine } from "../engine/live.js";

let engine = null;
let fresh = 0; // frames accepted since the last update
let lastFrameMs = null; // the newest frame's own time (the camera's clock)
let timer = null;
let framesMs = 0; // time spent taking in frames since the last update

const tenths = (ms) => Math.round(ms * 10) / 10;

async function start({ patches, regions, hello, everyMs }) {
  let list = [];
  if (regions) {
    const response = await fetch("/shared/regions.json");
    if (!response.ok) throw new Error(`couldn't load region definitions (${response.status})`);
    // What the believability check needs to know of each region: which side of the face it
    // is on and how high up (to compare left with right and upper with lower).
    list = (await response.json()).regions.map((region) => ({ side: region.side, centreY: region.centre[1] }));
  }
  engine = new LiveEngine({ patches, regions: list });
  engine.cameraMessage(hello);
  clearInterval(timer);
  timer = setInterval(update, everyMs);
  postMessage({ type: "ready" });
}

function update() {
  if (!engine || !fresh) return; // nothing new (the page is hidden, the camera stopped): say nothing
  fresh = 0;
  const started = performance.now();
  const result = engine.update();
  const wave = result.series?.face?.wave;
  postMessage({
    type: "estimate",
    estimate: estimateForPhone(result),
    t_frame_ms: lastFrameMs,
    update_ms: performance.now() - started,
    guess: result.guess, // the tracker's rate and how sure, for the PC's side-by-side check
    stages_ms: Object.fromEntries(Object.entries(engine.stages).map(([stage, ms]) => [stage, tenths(ms)])),
    frames_ms: tenths(framesMs),
    wave: wave?.length ? { fs: result.fs, values: wave } : null,
  });
  framesMs = 0;
}

self.onmessage = (event) => {
  const msg = event.data;
  if (msg.type === "start") {
    start(msg).catch((err) => postMessage({ type: "failed", error: String(err?.message ?? err) }));
  } else if (msg.type === "frame" && engine) {
    const started = performance.now();
    if (engine.addMessage(msg.buffer)) {
      fresh++;
      lastFrameMs = engine.lastFrameMs;
    }
    framesMs += performance.now() - started;
  } else if (msg.type === "camera" && engine) {
    engine.cameraMessage(msg.message);
  }
};
