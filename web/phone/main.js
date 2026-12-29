// Phone page: camera -> face tracking -> numbers to the PC.
//
// For every camera frame, send the face landmarks, precise timestamps and the
// average colour of each skin patch (Phase 1) and each skin region (Phase 2).
// Once the face has been in view for a few seconds, lock the camera's
// automatic adjustments where Safari allows it (step 3). No video ever leaves
// the phone.
//
// URL options: ?w=1280&h=720&fps=30 (requested camera size and frame rate);
// ?camera=rear starts with the rear camera (the Camera panel switches camera,
// lens, size and every control the camera offers while running);
// ?regions=0 measures and sends no regions (to compare the phone's ms/frame);
// ?tour or ?tour=45 goes through the page's modes by itself, that many seconds
// each (60 if not said), to measure what each one costs (tour.js); ?tour=mesh
// goes through the ways of giving the face mesh its picture instead;
// ?mesh=canvas (or half, cpu) uses another of those ways throughout than the
// usual one, the camera picture directly (meshfeed.js).

import {
  closeCamera, controlsFor, facingOf, formatValue, listCameras, lockCamera, openCamera, setControl, watchSettings,
} from "./camera.js";
import { averagePatches, loadPatches, patchPolygon, regionFor } from "./patches.js";
import { averageRegions, loadRegions, pixelPoints, regionsRect } from "./regions.js";
import {
  DEFAULT_GAIN, PulseFace, balancedTint, buildMesh, regionNeighbours, sideStrengths, vertexOpacity,
} from "./pulseface.js";
import { AimMeter, aimText, estimateText } from "./aim.js";
import { LoopCost } from "./cost.js";
import { Keeper, Outlet, describeKept, handOver, openKeptStore } from "./keep.js";
import { LocalEstimate } from "./local.js";
import { MeshFeed, USUAL_FEED, feedFrom } from "./meshfeed.js";
import { FaceSearch } from "./farface.js";
import { createMotionRecorder } from "./motion.js";
import { createPulsePainter } from "./pulsepaint.js";
import { startProblem } from "./startproblem.js";
import { SETS, Tour, modesFor, secondsFrom, setFrom } from "./tour.js";
import { createTracker } from "./tracker.js";
import { PhoneLink } from "./transport.js";
import { encodeFrame, PROTOCOL_VERSION } from "./protocol.js";
import { keepAwake } from "./wakelock.js";

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const want = {
  width: Number(params.get("w")) || 1280,
  height: Number(params.get("h")) || 720,
  fps: Number(params.get("fps")) || 30,
  facing: params.get("camera") === "rear" ? "environment" : "user", // which way the camera looks...
  deviceId: null, // ...or one particular camera (lens), once picked in the Camera panel
};
// The page in the new look (next.html) has the same parts
// under the same names, laid out differently, and a panel of its own (panel.js). What is
// measured, sent and stored is the same. Two things differ in what THIS file draws there:
// no dots or outlines on the person unless asked for, and no dashed search square (the new
// page draws thin frames of its own).
// The walking page (walk.html: the new look, the page to use) draws on the picture exactly
// what the working page draws: the face's points and the patches' outlines, and the dashed
// square while a far face is looked for. So it is not NEW_LOOK here.
const NEW_LOOK = document.documentElement.dataset.look === "new";
const measureRegions = params.get("regions") !== "0";
// The phone's own movement (gyroscope, accelerometer), sent along with the
// frames so the PC can tell camera shake from pulse (motion.js). ?motion=0 = off.
const useMotion = params.get("motion") !== "0";
const motion = createMotionRecorder();
let motionReported = ""; // what the PC was last told about the sensors
// Aiming aids: how steadily the camera is held on the face (aim.js), and the
// PC's latest estimate, shown here because the operator is looking here.
const aim = new AimMeter();
let problem = null; // why the last Start failed, and what to do (startproblem.js), or null
let lastEstimate = null; // { message, at }
// The phone's own estimate (local.js): the same pulse maths as the PC's, run on the phone, so
// the page gives a heart rate without a PC. ?local=0 = off (the PC's estimate only).
const useLocal = params.get("local") !== "0";
let local = null;
// Without a PC in reach (outdoors), the session is kept on this phone and handed over later
// (keep.js). ?keep=1 = keep it here even though the PC is there (to try it out at home).
const forceKeep = params.get("keep") === "1";
let keptStore = null; // the phone's storage for kept sessions, once it has opened (null: none)
// (Three seconds at most: a storage that never answers must not hold up Start.)
const keptStoreReady = Promise.race([openKeptStore(), new Promise((resolve) => setTimeout(() => resolve(null), 3000))])
  .then((store) => (keptStore = store));
// The automatic run through the modes (tour.js): ?tour, or ?tour=<seconds per mode>.
const tourSeconds = secondsFrom(params.get("tour"));
const tourSet = setFrom(params.get("tour")); // "modes", or "mesh": the ways of feeding the face mesh
// How the face mesh is given its picture (meshfeed.js). ?mesh=... sets it for the whole
// session; the automatic run ?tour=mesh changes it mode by mode.
const meshAsked = feedFrom(params.get("mesh"));
// A face too far away to be found in the whole picture is looked for in cut-outs of it
// (farface.js). ?far=0 switches that off: the mesh then sees the whole picture only, as before.
const farOn = params.get("far") !== "0";
const faceSearch = new FaceSearch();
let aimDrawn = false; // is the "aim here" frame on the overlay?
// A tap on the picture says where the face is: the search then looks only there, down to its
// smallest cut-out (for a face too small to be found by itself, or when something else in the
// picture was taken for a face).
$("stage").addEventListener("click", (event) => {
  const w = video.videoWidth;
  const h = video.videoHeight;
  if (!farOn || !meshFeed || !w || !h) return;
  const box = overlay.getBoundingClientRect();
  let across = (event.clientX - box.left) / box.width;
  if (!$("stage").classList.contains("unmirrored")) across = 1 - across; // the front camera is shown as in a mirror
  const down = (event.clientY - box.top) / box.height;
  if (!(across >= 0 && across <= 1 && down >= 0 && down <= 1)) return;
  faceSearch.window(w, h); // (so it knows the picture's size)
  faceSearch.aimTo({ x: across * w, y: down * h });
  $("far-note").hidden = false;
  link?.sendControl({ type: "mesh_aim", t_ms: performance.now(), x: Math.round(across * w), y: Math.round(down * h), picture: [w, h] });
});
$("far-everywhere").addEventListener("click", () => {
  faceSearch.aimTo(null);
  $("far-note").hidden = true;
  link?.sendControl({ type: "mesh_aim", t_ms: performance.now(), x: null, y: null });
});
let meshDefault = USUAL_FEED; // what is used outside a tour mode that says otherwise (set in start())
let meshNow = USUAL_FEED;
let meshFeed = null;
let tour = null; // made in start(), once it is known which modes this page can run
let tourWaitingSince = null;
const TOUR_WAIT_MS = 10000; // begin at the latest this long after the first frames, camera settled or not
// Pulse view: your own face, visibly pumping (pulseface.js). Button, or
// ?pulse / ?pulse=200 to start with it on, amplified that many times.
let pulseGain = Number(params.get("pulse")) > 1 ? Number(params.get("pulse")) : DEFAULT_GAIN;
let pulseOn = params.has("pulse");
let pulseFace = null; // the arithmetic (made fresh each time the view is switched on)
let pulseMesh = null; // the skin regions as one mesh
let pulsePainter = null; // the drawing (WebGL), made on first use
let pulseOpacity = null;
let lastPulseView = null;

const video = $("video");
const overlay = $("overlay");
const overlayCtx = overlay.getContext("2d");

// The analysed copy of each frame. The patch and region colour averages are
// read from this canvas. Face tracking looks at the camera picture itself,
// straight after this copy has been taken and within the same callback, so
// the landmarks and the colours come from the same frame (it once
// looked at this copy; handing the copy to the graphics chip cost 2 ms a
// frame: meshfeed.js). sRGB is asked for so Safari doesn't quietly convert
// colours to Display P3.
//
// It is also the picture you SEE: it lies over the <video> element and
// hides it. Reason (seen on an iPhone's rear cameras): Safari drew
// the rear camera's <video> at about 56% size in the middle of its box,
// while this copy held the full picture (the recording shows the face mesh
// filling it). So the outlines, drawn in this copy's coordinates, sat far
// outside the face on screen. Showing the copy itself means what you see is
// exactly what is measured, and the outlines can't drift from it.
const frameCanvas = $("frame");
const frameCtx = frameCanvas.getContext("2d", { willReadFrequently: true, colorSpace: "srgb" });

// requestVideoFrameCallback runs once per new camera frame and tells us when
// that frame was captured. Without it we fall back to polling.
const hasRVFC = "requestVideoFrameCallback" in HTMLVideoElement.prototype;

// One id per page load. Reconnects reuse it; reloading the page starts a new
// session (and a new recording on the PC).
const SESSION_ID =
  crypto.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;

let tracker = null;
let link = null;
let camera = null; // { stream, track, base, sets } from openCamera()
let watcher = null; // reports settings the camera changes by itself (after the lock)
// The frame loop belongs to one camera: switching camera raises this number,
// and a callback still waiting from the old camera sees it and stops.
let loopId = 0;

// Tell the PC when the page is hidden or shown: Safari pauses the camera
// while hidden, and this explains the gap in the recording.
document.addEventListener("visibilitychange", () => {
  link?.sendControl({ type: "visibility", state: document.visibilityState, t_ms: performance.now() });
  if (document.visibilityState === "hidden") link?.flush(); // a session kept on the phone: write what has gathered
});
window.addEventListener("pagehide", () => link?.flush());
let patches = null; // from shared/patches.json
let regions = []; // from shared/regions.json (stays empty with ?regions=0)
let lastPatchStats = [];
let lastRegionStats = [];
const PATCH_COLOURS = ["#ff7a3c", "#3cc8ff", "#78ff78", "#ffdc3c", "#dc78ff"];
let frameIndex = 0;
let lastDetectTs = -Infinity;
let showDots = !NEW_LOOK;
let lastVideoTime = -1;
let stats = freshStats();
const cost = new LoopCost(); // where each frame's time goes, lap by lap (cost.js)

// Camera lock: wait until the face has been in view this long, so
// auto-exposure has adjusted to the face before it is frozen.
const SETTLE_MS = 3000;
let lockState = "waiting"; // waiting -> locking -> done
let faceSince = null;
let cameraChanges = 0;

function freshStats() {
  // readMs / averageMs: of the processing time, how much went on reading the
  // pixels back and on averaging them (frames with a face only).
  return { frames: 0, faceFrames: 0, processingMs: 0, readMs: 0, averageMs: 0, since: performance.now() };
}

function setText(id, text, cls = "") {
  const el = $(id);
  el.textContent = text;
  el.className = cls;
}

function say(text, isError = false) {
  $("message").textContent = text;
  $("message").className = isError ? "bad" : "";
}

// Keep a copy of this page on the phone, so that it also opens (and measures, with the phone's
// own pulse maths) when the PC is off: sw.js. The status row says whether the copy is complete.
if ("serviceWorker" in navigator) {
  navigator.serviceWorker.addEventListener("message", (event) => {
    if (event.data?.type !== "stored") return;
    const { files, needed } = event.data;
    setText("st-offline", files >= needed ? "yes" : `not yet (${files} of ${needed} files saved)`, files >= needed ? "ok" : "bad");
  });
  navigator.serviceWorker.register("./sw.js")
    .then(() => navigator.serviceWorker.ready)
    .then((registration) => registration.active?.postMessage({ type: "stored?" }))
    .catch((err) => setText("st-offline", `no (${err.name})`, "bad"));
} else {
  setText("st-offline", "no (this browser can't)", "bad");
}

$("start").addEventListener("click", start);
$("toggle-pulse").addEventListener("click", () => setPulse(!pulseOn));
$("pulse-gain").addEventListener("input", () => {
  pulseGain = Number($("pulse-gain").value);
  $("pulse-gain-label").textContent = String(pulseGain);
});

function setPulse(on) {
  pulseOn = on && regions.length > 0; // needs the skin regions (not with ?regions=0)
  if (pulseOn && !pulsePainter) {
    try {
      pulseMesh = buildMesh(regions);
      pulsePainter = createPulsePainter($("pulse"), pulseMesh);
    } catch (err) {
      console.error(err);
    }
    if (!pulsePainter) {
      pulseOn = false;
      say("The pulse view can't be drawn in this browser (no WebGL).", true);
    }
  }
  pulseFace = null; // a fresh start each time
  lastPulseView = null;
  pulsePainter?.clear();
  $("pulse").style.visibility = pulseOn ? "visible" : "hidden";
  $("toggle-pulse").textContent = pulseOn ? "Hide pulse" : "Show pulse";
  $("pulse-gain").value = String(pulseGain);
  $("pulse-gain-label").textContent = String(pulseGain);
  $("pulse-panel").hidden = !pulseOn;
  $("pulse-status").textContent = "";
  overlayCtx.clearRect(0, 0, overlay.width, overlay.height);
}

function setDots(on) {
  showDots = on;
  $("toggle-dots").textContent = showDots ? "Hide overlay" : "Show overlay";
  if (!showDots) overlayCtx.clearRect(0, 0, overlay.width, overlay.height);
}
$("toggle-dots").addEventListener("click", () => setDots(!showDots));

/** Put the page into one mode of the automatic run (tour.js): what is drawn, and the phone's own maths on or off. */
function applyMode(mode) {
  setPulse(mode.view === "pulse");
  setDots(mode.view === "dots");
  if (local) local.paused = !mode.maths;
  meshNow = mode.mesh ?? meshDefault;
}

/**
 * The automatic run, once a second (from updateStats, right after the second's cost report
 * has gone out, so that every report lies wholly inside one mode).
 */
function stepTour() {
  if (!tour) return;
  const now = performance.now();
  tourWaitingSince ??= now;
  // Begin once the camera's settings are locked (or after a wait, if they never are): the
  // seconds before that are start-up, not a mode's cost.
  const mayBegin = tour.running || lockState === "done" || now - tourWaitingSince >= TOUR_WAIT_MS;
  const mode = mayBegin ? tour.tick(now) : null;
  if (mode) {
    applyMode(mode);
    link.sendControl({
      type: "tour", t_ms: now, finished: tour.finished, step: tour.finished ? null : tour.index + 1, steps: tour.modes.length,
      seconds_each: tour.secondsEach, view: mode.view, maths: mode.maths, mesh: meshNow, name: mode.name,
    });
  }
  $("tour-status").textContent = tour.text(now);
}

let letSleep = null; // undoes keepAwake()
let startedAt = null; // when Start succeeded, on the page's clock (null: not running)

/**
 * Starting failed part-way: switch off whatever was already switched on. Without this the
 * camera stayed on (its light too) under a page saying it couldn't start, the link kept
 * reconnecting, and a second tap on Start opened everything a second time.
 */
function undoStart() {
  loopId++; // a frame callback already waiting does nothing
  if (camera) closeCamera(camera);
  camera = null;
  video.srcObject = null;
  link?.close();
  link = null;
  local?.stop();
  local = null;
  motion.stop();
  meshFeed?.close();
  meshFeed = null;
  tracker?.landmarker?.close?.();
  tracker = null;
  tour = null;
  tourWaitingSince = null;
  $("tour-status").hidden = true;
  $("aim").hidden = true;
  letSleep?.();
  letSleep = null;
  startedAt = null;
  $("toggle-dots").disabled = $("toggle-pulse").disabled = true;
  $("camera-panel").hidden = true;
  setText("st-link", "idle");
  setText("st-rec", "–");
  setText("st-wake", "–");
}

async function start() {
  $("start").disabled = true;
  problem = null;
  try {
    letSleep = keepAwake((state) => setText("st-wake", state, state === "on" ? "ok" : "bad"));
    // Must be asked right here, in the tap itself: the iPhone refuses the
    // motion-sensor question anywhere else. (Not awaited yet: the question
    // is on screen while the rest gets ready.)
    const motionAsked = useMotion ? motion.start() : Promise.resolve("off");
    say("Opening the camera.");
    camera = await openCamera(video, want);
    patches = await loadPatches();
    if (measureRegions) regions = await loadRegions();
    say("Loading the face model.");
    tracker = await createTracker();
    meshFeed = new MeshFeed({ tracker, video, frameCanvas });
    // Make ready whatever the mesh will be asked for (the processor's copy of the model, if
    // wanted, is loaded now and not inside a measured second).
    const meshWanted = [meshAsked, ...(tourSeconds ? SETS[tourSet].map((mode) => mode.mesh ?? meshAsked) : [])];
    const meshReady = await meshFeed.prepare(meshWanted);
    meshDefault = meshNow = meshReady.includes(meshAsked) ? meshAsked : USUAL_FEED;

    const pcLink = new PhoneLink(`wss://${location.host}/ws/phone`, {
      onState: (s) => {
        setText("st-link", s, s === "open" ? "ok" : "bad");
        if (s !== "open") setText("st-rec", "paused", "bad");
      },
      onControl: (msg) => {
        if (msg.type === "welcome" && msg.recording) setText("st-rec", "on the PC", "ok");
        if (msg.type === "estimate") lastEstimate = { message: msg, at: performance.now() };
      },
      onClock: (rttMs) => setText("st-rtt", `${rttMs.toFixed(0)} ms`, rttMs < 100 ? "ok" : "bad"),
      hello: () => ({
        type: "hello",
        protocol: PROTOCOL_VERSION,
        session: SESSION_ID, // same id on reconnect: the PC continues the same recording
        page: "phone",
        userAgent: navigator.userAgent,
        requested: want,
        camera: camera.track.getSettings(),
        video: { width: video.videoWidth, height: video.videoHeight },
        tracker: { delegate: tracker.delegate, mediapipe: tracker.mediapipe, feed: meshDefault, far: farOn },
        rvfc: hasRVFC,
        patches: patches.map((p) => p.id),
        regions: regions.map((r) => r.id), // [] with ?regions=0
        motion: useMotion ? motion.state().status : "off",
      }),
    });
    // Everything the page sends goes through the outlet: to the PC if it answers within the
    // first second and a half of frames, otherwise into this phone's storage (keep.js).
    const keeper = new Keeper({ store: await keptStoreReady, session: SESSION_ID, onChange: showKeeping });
    link = new Outlet(pcLink, keeper, {
      forceKeep,
      onMode: (mode) => {
        if (mode !== "phone") return;
        setText("st-link", forceKeep ? "not asked (?keep=1)" : "no PC");
        navigator.storage?.persist?.().catch(() => {}); // ask the browser not to clear it by itself
        showKeeping(keeper);
      },
    });
    await motionAsked; // answered (or not needed) before the first frame goes out
    link.connect();
    if (useLocal) {
      local = new LocalEstimate({
        // With a PC connected, tell it what the phone worked out: the recording then holds
        // both, for comparing afterwards (pulsescape engine-check).
        onEstimate: (msg) => link.sendControl({
          type: "local_estimate", t_ms: performance.now(), t_frame_ms: msg.t_frame_ms, update_ms: Math.round(msg.update_ms),
          bpm: msg.estimate.bpm, clarity: msg.estimate.clarity, why: msg.estimate.why, status: msg.estimate.status,
          sure: msg.guess?.confidence ?? null,
          stages_ms: msg.stages_ms ?? null, // the update's time, stage by stage
          frames_ms: msg.frames_ms ?? null, // taking in the frames since the last update
        }),
        onProblem: (problem) => console.error("the phone's own estimate stopped:", problem),
      });
      local.start({ patches: patches.length, regions: regions.length > 0, hello: { type: "hello", camera: camera.track.getSettings() } });
    }
    $("aim").hidden = false;
    if (tourSeconds) {
      tour = new Tour(modesFor({ regions: regions.length > 0, maths: useLocal, meshes: meshReady }, SETS[tourSet]), tourSeconds);
      $("tour-status").hidden = false;
      $("tour-status").textContent = tour.text(performance.now());
    }

    $("start").hidden = true;
    startedAt = performance.now();
    $("toggle-dots").disabled = false;
    $("toggle-pulse").disabled = !regions.length;
    setPulse(pulseOn);
    await showCamera();
    say(`Running (${tracker.delegate}). Face the camera and hold still for ${SETTLE_MS / 1000} s.`);
    scheduleNextFrame();
  } catch (err) {
    console.error(err);
    undoStart();
    problem = startProblem(err);
    // The walking page lists the steps in the picture's place (#trouble, which only it has); the
    // other pages have only this line.
    say(document.querySelector("#trouble") ? problem.short : [problem.short, ...problem.steps].join(" "), true);
    $("start").hidden = false;
    $("start").disabled = false;
  }
}

/** The status row while a session is being kept on this phone: how much so far, or why it stopped. */
function showKeeping(keeper) {
  if (keeper.problem) {
    setText("st-rec", `NOT recording (phone storage: ${keeper.problem})`, "bad");
    return;
  }
  const s = keeper.summary;
  const seconds = s.started_ms === null ? 0 : Math.round((s.last_ms - s.started_ms) / 1000);
  setText("st-rec", `on this phone: ${seconds} s, ${(s.bytes / 1e6).toFixed(1)} MB`, "ok");
}

// Sessions kept on this phone at an earlier visit: say so, and offer to hand them to the PC.
async function showKept(said = "") {
  const store = await keptStoreReady;
  const sessions = store ? (await store.sessions()).filter((s) => s.session !== SESSION_ID) : [];
  $("kept").hidden = !sessions.length && !said;
  $("kept-send").hidden = $("kept-delete").hidden = !sessions.length;
  $("kept-text").textContent = [said, sessions.length ? `Kept on this phone: ${describeKept(sessions)}.` : ""].filter(Boolean).join(" ");
  return sessions;
}
// Opened with the PC in reach and sessions kept from earlier: hand them over without being
// asked. (Not with ?keep=1, which is for trying the keeping out. Out of reach the question
// simply gets no answer, and the button stays for later.)
showKept().then(async (sessions) => {
  if (!sessions.length || forceKeep) return;
  const inReach = await fetch("/api/kept", { cache: "no-store", signal: AbortSignal.timeout?.(2500) })
    .then((response) => response.ok).catch(() => false);
  if (inReach) sendKept();
});

$("kept-send").addEventListener("click", sendKept);

async function sendKept() {
  if ($("kept-send").disabled) return; // already sending
  $("kept-send").disabled = $("kept-delete").disabled = true;
  $("kept-text").textContent = "Sending to the PC…";
  const result = await handOver(keptStore, {
    skip: SESSION_ID,
    onProgress: (sent, total) => ($("kept-text").textContent = `Sending to the PC… ${Math.round((100 * sent) / total)}%`),
  });
  const names = result.done.map((d) => d.recording).join(", ");
  const said = [
    result.done.length ? `Sent to the PC: ${names}.` : "",
    result.problem ? `Could not send${result.done.length ? " the rest" : ""} (is the PC running and in reach?): ${result.problem}.` : "",
  ].filter(Boolean).join(" ");
  $("kept-send").disabled = $("kept-delete").disabled = false;
  await showKept(said);
}

$("kept-delete").addEventListener("click", async () => {
  const sessions = await showKept();
  if (!sessions.length || !confirm(`Delete ${describeKept(sessions)} from this phone without sending? This cannot be undone.`)) return;
  for (const s of sessions) await keptStore.remove(s.session);
  await showKept("Deleted.");
});

function scheduleNextFrame() {
  const id = loopId;
  if (hasRVFC) video.requestVideoFrameCallback((now, meta) => onFrame(now, meta, id));
  else requestAnimationFrame((now) => pollForFrame(now, id));
}

// Fallback without requestVideoFrameCallback: act when the video time moves.
function pollForFrame(now, id) {
  if (id !== loopId) return;
  if (video.currentTime !== lastVideoTime) {
    lastVideoTime = video.currentTime;
    onFrame(now, { mediaTime: video.currentTime }, id);
  } else {
    requestAnimationFrame((later) => pollForFrame(later, id));
  }
}

// `now`: phone clock when this callback ran. `meta`: what the browser knows
// about the frame (capture time, position in the stream, frame counter).
function onFrame(now, meta, id) {
  if (id !== loopId) return; // left over from a camera that has been switched off
  const t0 = performance.now();
  cost.begin(t0);
  try {
    const w = video.videoWidth;
    const h = video.videoHeight;
    if (w && h) processFrame(now, meta, w, h, t0);
  } catch (err) {
    console.error(err);
    say(`Frame error: ${err.message}`, true);
  }
  scheduleNextFrame();
}

function processFrame(now, meta, w, h, t0) {
  if (frameCanvas.width !== w || frameCanvas.height !== h) {
    frameCanvas.width = overlay.width = w;
    frameCanvas.height = overlay.height = h;
    $("stage").style.setProperty("--aspect", String(w / h));
  }
  // One copy of this frame; everything below reads from it.
  frameCtx.drawImage(video, 0, 0, w, h);
  cost.lap("copy");

  // MediaPipe needs strictly increasing timestamps.
  const detectTs = Math.max(now, lastDetectTs + 0.01);
  lastDetectTs = detectTs;
  // On the camera picture itself (unless ?mesh or a probe says otherwise): the whole of it, or,
  // while no face is found there, a cut-out of it (farface.js). The points are fractions of
  // the whole picture either way.
  const searching = farOn && meshNow === USUAL_FEED;
  const win = searching ? faceSearch.window(w, h) : null;
  const result = meshFeed.detect(meshNow, w, h, detectTs, win);
  const face = result.faceLandmarks?.[0] ?? null;
  if (searching) {
    const note = faceSearch.saw(face);
    if (note) link.sendControl({ type: "mesh_window", t_ms: performance.now(), ...note });
    if (faceSearch.takeLetGo()) {
      // Nothing where you tapped for a while, and a face turned up elsewhere: the search ended
      // the pointing by itself (farface.js). The same as "Look everywhere", said to the recording too.
      $("far-note").hidden = true;
      link.sendControl({ type: "mesh_aim", t_ms: performance.now(), x: null, y: null });
    }
  }

  let landmarks = null;
  if (face) {
    landmarks = new Float32Array(face.length * 3);
    for (let i = 0; i < face.length; i++) {
      landmarks[3 * i] = face[i].x;
      landmarks[3 * i + 1] = face[i].y;
      landmarks[3 * i + 2] = face[i].z;
    }
  }
  const transform = face ? result.facialTransformationMatrixes?.[0]?.data ?? null : null;
  cost.lap("mesh");

  // Patch and region colours, read from the SAME canvas the landmarks came
  // from. Reading pixels back is the slow part, so it happens once per frame:
  // one getImageData over the smallest rectangle holding every patch and
  // every region; both averages then read from that one copy.
  let polys = null;
  let patchStats = [];
  let regionStats = [];
  let points = null;
  if (face) {
    polys = patches.map((p) => patchPolygon(p, face, w, h));
    let rect = regionFor(polys, w, h);
    if (regions.length) {
      points = pixelPoints(face, w, h);
      rect = unionRect(rect, regionsRect(points, regions, w, h));
    }
    // (The browser may finish the drawImage above only now, so "read" can include it.)
    cost.lap("shapes");
    const tRead = performance.now();
    const pixels = frameCtx.getImageData(rect.x, rect.y, rect.w, rect.h).data;
    cost.lap("read");
    const tAverage = performance.now();
    patchStats = averagePatches(pixels, rect, polys, w, h);
    if (points) regionStats = averageRegions(pixels, rect, regions, points, w, h);
    cost.lap("average");
    stats.readMs += tAverage - tRead;
    stats.averageMs += performance.now() - tAverage;
    lastPatchStats = patchStats;
    lastRegionStats = regionStats;
  }
  // Everything this frame cost the phone: tracking, pixel read-back, averaging.
  const processingMs = performance.now() - t0;

  const message = encodeFrame({
    faceFound: !!face,
    frameIndex: frameIndex++,
    presentedFrames: meta.presentedFrames ?? 0,
    tCallbackMs: now,
    tCaptureMs: meta.captureTime > 0 ? meta.captureTime : NaN,
    tMediaMs: typeof meta.mediaTime === "number" ? meta.mediaTime * 1000 : NaN,
    tSendMs: performance.now(),
    processingMs,
    width: w,
    height: h,
    landmarks,
    transform,
    patches: patchStats,
    regions: regionStats,
    motion: useMotion ? motion.take() : [],
  });
  link.sendFrame(message);
  local?.frame(message); // the same bytes to the phone's own pulse maths
  aim.update(landmarks, w, h, meta.captureTime > 0 ? meta.captureTime : now);
  cost.lap("send");

  if (pulseOn) {
    pulseFace ??= new PulseFace(patches.length, regions.length, regionNeighbours(regions));
    // null while settling or without a face
    lastPulseView = pulseFace.update(face ? patchStats : null, face ? regionStats : null);
    drawPulse(lastPulseView, points, w, h);
  } else {
    drawOverlay(face, polys, w, h);
  }
  if (searching && !NEW_LOOK) drawAimFrame(face, win, w, h);
  cost.lap("draw");
  cost.end(!!face);
  updateStats(!!face, processingMs);
  maybeLockCamera(!!face);
}

/** Smallest rectangle holding both rectangles ({x, y, w, h} in pixels). */
function unionRect(a, b) {
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  return { x, y, w: Math.max(a.x + a.w, b.x + b.w) - x, h: Math.max(a.y + a.h, b.y + b.h) - y };
}

function maybeLockCamera(faceFound) {
  if (lockState !== "waiting") return;
  if (!faceFound) {
    faceSince = null;
    return;
  }
  faceSince ??= performance.now();
  if (performance.now() - faceSince < SETTLE_MS) return;
  lockState = "locking";
  say("Locking the camera's settings.");
  const cam = camera; // the camera may be switched while this runs: then drop the result
  lockCamera(cam.track, cam.base, cam.sets)
    .then((report) => {
      if (cam !== camera) return;
      link.setSticky("camera_report", report);
      showCameraReport(report);
      buildControls(); // the lock changed some of them
      watcher = watchSettings(cam.track, (changes) => {
        cameraChanges++;
        link.sendControl({ type: "camera_change", t_ms: performance.now(), changes });
        renderNotes(report);
      });
      const locked = report.attempts.filter((a) => a.result === "locked").length;
      say(`Running (${tracker.delegate}). Camera: ${locked} of ${report.attempts.length} controls locked.`);
      if (report.after.backgroundBlur) {
        say("Portrait video effect is ON: it alters skin pixels. Turn it off in Control Centre → Video Effects.", true);
      }
    })
    .catch((err) => {
      console.error(err);
      if (cam === camera) say(`Camera lock failed: ${err.message}`, true);
    })
    .finally(() => {
      if (cam === camera) lockState = "done";
    });
}

// ---------------------------------------------------------------------------
// The Camera panel: which camera, what size, and every control it offers.

function option(value, text) {
  const el = document.createElement("option");
  el.value = value;
  el.textContent = text;
  return el;
}

/**
 * After a camera has been opened: mirror or not, list the cameras, build
 * its controls. The panel is a convenience: a problem drawing it is shown
 * in the panel and must never stop the measurement itself.
 */
async function showCamera() {
  try {
    await fillCameraPanel();
  } catch (err) {
    console.error(err);
    $("camera-said").textContent = `The camera panel couldn't be drawn: ${err.message}`;
    $("camera-said").className = "bad";
  }
  $("camera-panel").hidden = false;
}

async function fillCameraPanel() {
  // A selfie is shown as in a mirror; the rear camera shows the scene as it is.
  $("stage").classList.toggle("unmirrored", facingOf(camera.track) === "environment");
  $("camera-summary").textContent = `Camera: ${camera.track.label || "unnamed"}`;
  const cameras = await listCameras().catch(() => []);
  const select = $("camera-select");
  select.replaceChildren(
    option("facing:user", "Front (the browser's choice)"),
    option("facing:environment", "Rear (the browser's choice of lens)"),
    ...cameras.map((c) => option(`id:${c.deviceId}`, c.label))
  );
  select.value = want.deviceId ? `id:${want.deviceId}` : `facing:${want.facing}`;
  const size = `${want.width}x${want.height}`;
  const sizes = $("camera-size");
  if (![...sizes.options].some((o) => o.value === size)) sizes.append(option(size, size.replace("x", " x ")));
  sizes.value = size;
  select.disabled = sizes.disabled = false;
  buildControls();
  $("camera-table").hidden = true; // the lock table belongs to the previous camera until this one is locked
  $("camera-lock-summary").textContent = "Automatic adjustments are locked once a face has been in view for 3 s.";
  $("camera-notes").textContent = "";
  $("camera-said").textContent = "";
  $("camera-panel").hidden = false;
}

/** One row per control the camera says it has (camera.js: controlsFor). */
function buildControls() {
  const track = camera.track;
  const controls = controlsFor(track.getCapabilities?.() ?? {}, track.getSettings());
  const rows = controls.map((control) => {
    try {
      return controlRow(control);
    } catch (err) {
      console.error(err); // one odd control must not take the others with it
      return controlRow({ name: control.name, label: control.label, kind: "broken" });
    }
  });
  if (!rows.length) {
    const none = document.createElement("p");
    none.textContent = "This camera offers this browser no controls.";
    rows.push(none);
  }
  $("camera-controls").replaceChildren(...rows);
}

function controlRow(control) {
  const row = document.createElement("label");
  row.className = "row";
  const name = document.createElement("span");
  name.textContent = control.label;
  const shown = document.createElement("output");
  row.append(name);
  if (control.kind === "broken") {
    shown.textContent = "couldn't be shown";
    row.append(shown);
  } else if (control.kind === "range") {
    const input = document.createElement("input");
    Object.assign(input, { type: "range", min: control.min, max: control.max, step: control.step });
    input.value = String(control.value);
    shown.textContent = formatValue(+Number(control.value).toFixed(2));
    // While dragging only the number moves; the camera is told when the finger lifts.
    input.addEventListener("input", () => (shown.textContent = formatValue(+Number(input.value).toFixed(2))));
    input.addEventListener("change", () => applyControl(control, Number(input.value)));
    row.append(input, shown);
  } else if (control.kind === "choice") {
    const input = document.createElement("select");
    input.append(...control.options.map((o) => option(o, o)));
    input.value = control.value ?? "";
    input.addEventListener("change", () => applyControl(control, input.value));
    row.append(input);
  } else if (control.kind === "toggle") {
    const input = document.createElement("input");
    input.type = "checkbox";
    input.checked = control.value;
    input.addEventListener("change", () => applyControl(control, input.checked));
    row.append(input);
  } else {
    shown.textContent =
      `${formatValue(control.offers)}${control.value === undefined ? "" : ` (now ${formatValue(control.value)})`}: nothing to choose`;
    row.append(shown);
  }
  return row;
}

async function applyControl(control, value) {
  const cam = camera;
  const outcome = await setControl(cam, control.name, value);
  if (cam !== camera) return;
  watcher?.resync(); // a change made on purpose is not "the camera changed by itself"
  // The PC keeps it with the recording: a zoom or torch change explains a jump in the colours.
  link.sendControl({
    type: "camera_set", t_ms: performance.now(), control: control.name, requested: value,
    result: outcome.result, value: outcome.value ?? null, detail: outcome.detail ?? null,
  });
  const said = {
    set: `${control.label}: now ${formatValue(outcome.value)}`,
    sent: `${control.label}: switched ${value ? "on" : "off"} (the browser can't confirm it)`,
    ignored: `${control.label}: the camera ignored that (still ${formatValue(outcome.value)})`,
    error: `${control.label}: refused (${outcome.detail})`,
  }[outcome.result];
  $("camera-said").textContent = said;
  $("camera-said").className = outcome.result === "set" || outcome.result === "sent" ? "" : "bad";
  buildControls(); // show what the camera reports now (one control can move another)
}

$("camera-select").addEventListener("change", () => {
  const [kind, value] = $("camera-select").value.split(/:(.*)/s);
  switchCamera(kind === "id" ? { deviceId: value } : { deviceId: null, facing: value });
});
$("camera-size").addEventListener("change", () => {
  const [width, height] = $("camera-size").value.split("x").map(Number);
  switchCamera({ width, height });
});

/** Close the camera and open another (or the same at another size). The session and recording carry on. */
async function switchCamera(change) {
  const previous = { ...want };
  Object.assign(want, change);
  loopId++; // stops the old camera's frame loop
  watcher?.stop();
  watcher = null;
  $("camera-select").disabled = $("camera-size").disabled = true;
  say("Switching camera…");
  closeCamera(camera);
  try {
    try {
      camera = await openCamera(video, want);
    } catch (err) {
      console.error(err);
      say(`Couldn't open that camera (${err.message}). Going back to the one before.`, true);
      Object.assign(want, previous);
      camera = await openCamera(video, want);
    }
  } catch (err) {
    console.error(err);
    say(`No camera could be opened: ${err.message}. Reload the page.`, true);
    return;
  }
  // A different camera: its automatic adjustments must settle and be locked
  // again, and what the pulse view learned belongs to the old picture.
  lockState = "waiting";
  faceSince = null;
  cameraChanges = 0;
  faceSearch.reset(); // another picture: where the face was, or was pointed at, no longer holds
  $("far-note").hidden = true;
  setPulse(pulseOn);
  await showCamera();
  const switched = {
    type: "camera_switch", t_ms: performance.now(), label: camera.track.label,
    settings: camera.track.getSettings(), requested: { ...want },
  };
  link.sendControl(switched);
  local?.camera(switched); // front <-> rear: the phone's own estimate starts afresh too
  if (!$("message").classList.contains("bad")) {
    say(`Running (${tracker.delegate}). Hold still for ${SETTLE_MS / 1000} s…`);
  }
  scheduleNextFrame();
}

function showCameraReport(report) {
  const rows = report.attempts.map((a) => {
    const tr = document.createElement("tr");
    const result = a.detail ? `${a.result} (${a.detail})` : a.result;
    for (const [text, cls] of [
      [a.control, ""],
      [formatValue(report.capabilities[a.control]), ""],
      [result, a.result === "locked" ? "ok" : "bad"],
    ]) {
      const td = document.createElement("td");
      td.textContent = text;
      td.className = cls;
      tr.append(td);
    }
    return tr;
  });
  $("camera-table").tBodies[0].replaceChildren(...rows);
  $("camera-table").hidden = false;
  const locked = report.attempts.filter((a) => a.result === "locked").length;
  $("camera-lock-summary").textContent = `Automatic adjustments: ${locked} of ${report.attempts.length} locked`;
  renderNotes(report);
  $("camera-panel").hidden = false;
}

function renderNotes(report) {
  const s = report.after;
  const wc = report.webcodecs;
  const lines = [
    `Now: ${s.width}x${s.height} @ ${formatValue(s.frameRate)} fps` +
      (s.exposureTime !== undefined ? `, exposure ${formatValue(s.exposureTime)}` : "") +
      (s.colorTemperature !== undefined ? `, ${formatValue(s.colorTemperature)} K` : ""),
    `Automatic setting changes since lock: ${cameraChanges}`,
    `WebCodecs: page ${wc.window.MediaStreamTrackProcessor ? "yes" : "no"}, worker ${
      wc.worker?.MediaStreamTrackProcessor ? "yes" : "no"
    }`,
  ];
  $("camera-notes").textContent = lines.join(" · ");
}

function drawOverlay(face, polys, w, h) {
  if (!showDots) return;
  overlayCtx.clearRect(0, 0, w, h);
  if (!face) return;
  overlayCtx.fillStyle = "rgba(80, 220, 255, 0.55)";
  const r = Math.max(2, w / 400);
  for (const p of face) overlayCtx.fillRect(p.x * w - r / 2, p.y * h - r / 2, r, r);
  // Patch outlines: the exact areas being averaged.
  overlayCtx.lineWidth = Math.max(2, w / 240);
  polys.forEach((poly, i) => {
    overlayCtx.strokeStyle = PATCH_COLOURS[i % PATCH_COLOURS.length];
    overlayCtx.beginPath();
    poly.forEach(([x, y], k) => (k ? overlayCtx.lineTo(x, y) : overlayCtx.moveTo(x, y)));
    overlayCtx.closePath();
    overlayCtx.stroke();
  });
}

/**
 * For a far face (farface.js). No face: a dashed square in the middle, the smallest place the
 * finder looks, so the owner knows where to aim. Face found in a cut-out: its outline, thin.
 */
function drawAimFrame(face, win, w, h) {
  const frame = face ? win : faceSearch.aimAt();
  const dotsDrawn = showDots && !pulseOn; // drawOverlay has just cleared and drawn the overlay
  if (!frame) {
    if (aimDrawn && !dotsDrawn) overlayCtx.clearRect(0, 0, w, h);
    aimDrawn = false;
    return;
  }
  if (!dotsDrawn) overlayCtx.clearRect(0, 0, w, h);
  overlayCtx.save();
  overlayCtx.lineWidth = Math.max(2, w / 300);
  overlayCtx.strokeStyle = face ? "rgba(255, 255, 255, 0.35)" : "rgba(255, 255, 255, 0.8)";
  overlayCtx.setLineDash(face ? [] : [w / 40, w / 40]);
  overlayCtx.strokeRect(frame.x, frame.y, frame.side, frame.side);
  overlayCtx.restore();
  aimDrawn = true;
}

/** Pulse view: lay the flush over the camera picture (see pulseface.js, pulsepaint.js). */
function drawPulse(view, points, w, h) {
  if (!view || !points || !(view.steady > 0)) {
    pulsePainter.clear(); // nothing to show: the plain camera picture
    return;
  }
  pulseOpacity = vertexOpacity(pulseMesh, view.levels, pulseGain, undefined, pulseOpacity ?? undefined);
  pulsePainter.draw(points, w, h, pulseOpacity, balancedTint(view.skin));
}

/** One line under the picture saying what the pulse view is doing (once a second). */
function pulseStatus(faceFound) {
  const view = lastPulseView;
  if (!view) return faceFound ? "Settling…" : "No face in view.";
  if (!view.calm) return "Movement: paused for a moment. Hold still.";
  if (!view.clear) return "Looking for a steady heartbeat… Hold still in good light (a clear pulse takes about 6 s, a faint one longer).";
  // Areas that don't look like the face that was learned (a hand, an ice
  // pack, a big change of pose or light): drawn by what is there now, but
  // not counted as face.
  const covered = view.changedCount
    ? ` · ${view.changedCount} of ${regions.length} areas look covered or changed (shown, not counted)`
    : "";
  const sides = sideStrengths(view, regions);
  const pct = (s) => (s ? `${Math.round(100 * s.strength)} ± ${Math.max(1, Math.round(100 * s.error))}%` : "–");
  if (!sides.right && !sides.left) return `Heartbeat found. Measuring how strongly each area pulses…${covered}`;
  return `Estimated pulse strength: right side ${pct(sides.right)} · left side ${pct(sides.left)}${covered}`;
}

function updateStats(faceFound, processingMs) {
  stats.frames++;
  stats.processingMs += processingMs;
  if (faceFound) stats.faceFrames++;
  const elapsed = performance.now() - stats.since;
  if (elapsed < 1000) return;
  const face = stats.faceFrames >= stats.frames / 2;
  const cutOut = farOn && meshNow === USUAL_FEED ? faceSearch.current : null;
  setText("st-face", face ? (cutOut ? `yes (far: found in a ${cutOut.side} px cut-out)` : "yes")
    : farOn && faceSearch.aimAt() ? "no (if very far away: tap the face on the picture)" : "no", face ? "ok" : "bad");
  setText("st-fps", ((stats.frames * 1000) / elapsed).toFixed(1));
  setText("st-proc", (stats.processingMs / stats.frames).toFixed(1));
  setText("st-sent", link.dropped ? `${link.sent} (${link.dropped} lost)` : String(link.sent));
  if (pulseOn) $("pulse-status").textContent = pulseStatus(face);
  // Once a second, into the recording: where the frames' time went (cost.js), and what was
  // being drawn and worked out meanwhile, since both change the cost.
  const spent = cost.take({
    view: pulseOn ? "pulse" : showDots ? "dots" : "plain", maths: !!local?.worker && !local.paused, regions: regions.length,
    step: tour?.running ? tour.index + 1 : null, // which mode of the automatic run (tour.js), if one is running
    mesh: meshNow, // how the face mesh was given its picture (meshfeed.js)
    window: cutOut ? cutOut.side : null, // ... and whether only a cut-out of it, of this side (farface.js)
  });
  if (spent) link.sendControl(spent);
  stepTour();
  showAim();
  showMotion();
  $("patch-info").textContent = face
    ? [
        ...lastPatchStats.map((s, i) => `${patches[i].id} ${(s.count / 1000).toFixed(1)}k px`),
        regionSummary(),
        `read ${(stats.readMs / stats.faceFrames).toFixed(1)} ms + average ${(stats.averageMs / stats.faceFrames).toFixed(1)} ms`,
      ].join(" · ")
    : "";
  stats = freshStats();
}

// Once a second: the steadiness bar and the PC's estimate.
function showAim() {
  const s = aim.state();
  const fill = $("aim-fill");
  fill.style.width = `${(100 * s.steadiness).toFixed(0)}%`;
  fill.className = s.verdict === "steady" ? "good" : s.verdict === "moving" ? "fair" : "poor";
  $("aim-text").textContent = aimText(s);
  // The phone's own estimate whenever it has a fresh one; else the PC's (?local=0, or the
  // phone's maths has not answered yet).
  const own = local?.latest && performance.now() - local.latest.at <= 3000;
  const estimate = own ? local.latest : lastEstimate;
  const age = estimate ? performance.now() - estimate.at : Infinity;
  let text = estimateText(estimate?.message ?? null, age, own ? "on this phone" : "from the PC");
  // A rate read while the picture is shaking is not to be trusted, whatever its "clarity".
  if (estimate?.message?.bpm != null && age <= 3000 && s.verdict === "shaky") text += " · NOT reliable while shaking";
  $("aim-estimate").textContent = text;
}

// Once a second: are the motion sensors delivering? Tell the screen, and the PC when it changes.
function showMotion() {
  const m = useMotion ? motion.state() : { status: "off", rateHz: NaN, detail: "" };
  const rate = Number.isFinite(m.rateHz) ? Math.round(m.rateHz) : null;
  const text = m.status === "on" ? (rate ? `${rate}/s` : "on") : m.status === "silent" ? "no data" : m.status;
  setText("st-motion", text, m.status === "on" ? "ok" : m.status === "off" ? "" : "bad");
  // Report once the rate is known (2 s of samples), and again whenever the status changes.
  if (m.status === "on" && m.total < 120) return;
  const key = `${m.status}/${m.status === "on" ? "rate" : ""}`;
  if (key === motionReported) return;
  if (link.setSticky) {
    link.setSticky("motion", { type: "motion", t_ms: performance.now(), status: m.status, rate_hz: rate, detail: m.detail || null });
    motionReported = key;
  }
}

// A reference heart rate (watch, oximeter, counted pulse) typed in while recording: it goes into
// the recording with the time it was noted, so the estimates can be scored against it afterwards.
$("ref-send").addEventListener("click", () => {
  const bpm = Number($("ref-bpm").value);
  if (!(bpm >= 20 && bpm <= 250)) {
    $("ref-said").textContent = "enter 20-250";
    return;
  }
  const sent = link?.sendControl({ type: "reference", t_ms: performance.now(), bpm, note: "entered on the phone" });
  $("ref-said").textContent = sent ? `noted ${bpm}` : "not connected";
});

// ---------------------------------------------------------------------------
// For the new look's panel (panel.js): what this page knows, as values instead of words. The
// panel reads it a few times a second. Nothing here is measured afresh or sent anywhere.
window.pulsescapePhone = {
  snapshot() {
    const now = performance.now();
    // The phone's own estimate whenever it has a fresh one, else the PC's (as showAim above).
    const own = !!local?.latest && now - local.latest.at <= 3000;
    const estimate = own ? local.latest : lastEstimate;
    const far = farOn && meshNow === USUAL_FEED;
    return {
      started: startedAt !== null,
      problem, // why Start failed: { short, title, steps }, or null (startproblem.js)
      runningS: startedAt === null ? 0 : (now - startedAt) / 1000,
      link: { mode: link?.mode ?? "undecided", open: !!link?.isOpen }, // "phone" = no PC: kept on this phone
      estimate: estimate?.message ?? null,
      ageS: estimate ? (now - estimate.at) / 1000 : Infinity,
      aim: aim.state(), // how steadily the face is held, and its width in the picture's pixels
      box: aim.box, // where the face is in the picture (fractions of it), or null
      wander: aim.wander(), // its travel over the last second (aim.js)
      // How fast the phone itself is turning, degrees a second over the last second (motion.js);
      // not a number when its sensors are off, not allowed or silent.
      turn: useMotion ? motion.state().turn : NaN,
      // The far-face search: where it looks in this frame (null = the whole picture), whether you
      // pointed, and whether it has widened (nothing where you pointed for a while: farface.js).
      search: far ? { window: faceSearch.current, picture: [faceSearch.w, faceSearch.h], pointed: !!faceSearch.spot, widened: !!faceSearch.widened } : null,
      // The whole face's pulse over the last 10 s from the phone's own maths ({fs, values},
      // newest last), and when it came (page clock, ms; its newest sample is about then). Null
      // without the phone's own estimate: the PC's short message carries no wave.
      wave: own ? local.latest.wave ?? null : null,
      waveAt: own ? local.latest.at : null,
      // Which way the camera looks: "user" (front) or "environment" (rear); before Start, the one Start will open.
      facing: camera ? facingOf(camera.track) ?? want.facing : want.facing,
      // The camera's name as the browser gives it ("Back Telephoto Camera" on an iPhone), or null
      // before Start; and its zoom ({min, max, step, value}), or null if it offers none.
      lens: camera?.track.label || null,
      zoom: zoomControl(),
    };
  },
  /** Set the camera's zoom, as the Camera panel's own zoom row does (the PC is told; the panel redrawn). */
  setZoom(value) {
    const zoom = zoomControl();
    if (!zoom || !Number.isFinite(value)) return false;
    applyControl(zoom, Math.min(zoom.max, Math.max(zoom.min, value)));
    return true;
  },
  /**
   * Before Start: which way the camera that Start opens looks, "user" (front) or "environment"
   * (rear). Once it runs, the Camera panel's list switches it (switchCamera). Returns the choice.
   */
  choose({ facing } = {}) {
    if (startedAt === null && (facing === "user" || facing === "environment")) {
      want.facing = facing;
      want.deviceId = null;
    }
    return want.facing;
  },
};

/** The running camera's zoom as a control ({ name, min, max, step, value }: camera.js), or null. */
function zoomControl() {
  const track = camera?.track;
  if (!track) return null;
  return controlsFor(track.getCapabilities?.() ?? {}, track.getSettings()).find((c) => c.name === "zoom" && c.kind === "range") ?? null;
}

function regionSummary() {
  if (!measureRegions) return "regions off";
  const counts = lastRegionStats.map((s) => s.count).sort((a, b) => a - b);
  if (!counts.length) return "regions –";
  const median = counts[Math.floor(counts.length / 2)];
  return `${counts.length} regions, median ${median} px`;
}
