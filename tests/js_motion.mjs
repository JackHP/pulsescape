// Node checks for the phone's motion-sensor recorder (web/phone/motion.js), the
// aiming aid (web/phone/aim.js) and the motion part of the frame message
// (web/phone/protocol.js). Prints one JSON line for tests/test_motion.py.
import { AimMeter, SHAKY_ABOVE, STEADY_BELOW, aimText, estimateText } from "../web/phone/aim.js";
import { createMotionRecorder, sampleFrom } from "../web/phone/motion.js";
import { encodeFrame, MAX_MOTION } from "../web/phone/protocol.js";

const out = {};

// A stand-in for `window`: remembers listeners and lets the test fire events.
function fakeTarget() {
  const listeners = new Set();
  return {
    addEventListener: (type, fn) => type === "devicemotion" && listeners.add(fn),
    removeEventListener: (type, fn) => listeners.delete(fn),
    fire: (event) => listeners.forEach((fn) => fn(event)),
    count: () => listeners.size,
  };
}
const event = (t, k = 1) => ({
  timeStamp: t,
  rotationRate: { alpha: 0.5 * k, beta: -1.25 * k, gamma: 2 * k },
  accelerationIncludingGravity: { x: 0.1, y: -9.8, z: 0.3 },
  acceleration: { x: 0.01, y: 0.02, z: -0.03 },
});

// --- how fast the phone itself is turning, over the last second ----------------------------------
{
  let clock = 5000;
  const target = fakeTarget();
  const rec = createMotionRecorder({ target, now: () => clock, Sensor: {} });
  await rec.start();
  const none = rec.state().turn; // nothing received yet
  const turning = (t, dps) => ({ timeStamp: t, rotationRate: { alpha: dps, beta: 0, gamma: 0 }, accelerationIncludingGravity: { x: 0, y: -9.8, z: 0 } });
  for (let i = 0; i < 5; i++) { clock += 1000 / 60; target.fire(turning(clock, 20)); }
  const tooFew = rec.state().turn; // five samples say too little
  for (let i = 0; i < 115; i++) { clock += 1000 / 60; target.fire(turning(clock, 20)); } // 2 s in a walking hand
  const walking = rec.state().turn;
  for (let i = 0; i < 90; i++) { clock += 1000 / 60; target.fire(turning(clock, i % 2 ? 0.1 : -0.1)); } // then on a tripod
  const tripod = rec.state().turn; // only the last second counts, and the size of the turning, not its sign
  clock += 3000; // the sensors fall silent
  const silent = rec.state().turn;
  rec.stop();
  out.turn = { none, tooFew, walking, tripod, silent, afterStop: rec.state().turn };
}

// --- the iPhone way: must ask; allowed -------------------------------------------------------
{
  let clock = 1000;
  const target = fakeTarget();
  let asked = 0;
  const Sensor = { requestPermission: async () => { asked++; return "granted"; } };
  const rec = createMotionRecorder({ target, now: () => clock, Sensor });
  const before = rec.state().status;
  const promise = rec.start();
  const askedAtOnce = asked; // the question must go out inside the tap, before anything is awaited
  const status = await promise;
  for (let i = 0; i < 120; i++) { // 2 s at 60 a second, each event stamped 3 ms before it arrives
    clock = 1000 + (i * 1000) / 60;
    target.fire(event(clock - 3, i));
  }
  const state = rec.state();
  const taken = rec.take();
  out.granted = {
    before, askedAtOnce, status, listening: target.count(), state, taken: taken.length, first: taken[0], last: taken.at(-1),
    takenAgain: rec.take().length,
  };
  rec.stop();
  out.granted.listeningAfterStop = target.count();
}
// --- refused ---------------------------------------------------------------------------------
{
  const target = fakeTarget();
  const rec = createMotionRecorder({ target, now: () => 0, Sensor: { requestPermission: async () => "denied" } });
  out.denied = { status: await rec.start(), listening: target.count(), state: rec.state() };
}
// --- a browser that doesn't ask (Android, desktop), one without sensors, one that throws -------
{
  const target = fakeTarget();
  const rec = createMotionRecorder({ target, now: () => 5, Sensor: function DeviceMotionEvent() {} });
  const status = await rec.start();
  target.fire({ timeStamp: 5, rotationRate: null, accelerationIncludingGravity: null, acceleration: null }); // a laptop: empty events
  const afterEmpty = rec.state();
  target.fire(event(4));
  out.noQuestion = { status, afterEmpty, afterReal: rec.state().status, sample: rec.take()[0] };
  out.unsupported = await createMotionRecorder({ target: fakeTarget(), Sensor: undefined }).start();
  const broken = createMotionRecorder({ target: fakeTarget(), Sensor: { requestPermission: async () => { throw new Error("not in a tap"); } } });
  out.broken = { status: await broken.start(), state: broken.state() };
}
// --- frames stop flowing: the waiting samples are capped, newest kept --------------------------
{
  let clock = 0;
  const target = fakeTarget();
  const rec = createMotionRecorder({ target, now: () => clock, Sensor: function DeviceMotionEvent() {} });
  await rec.start();
  for (let i = 0; i < 700; i++) { clock = i; target.fire(event(i)); }
  const taken = rec.take();
  out.capped = { taken: taken.length, firstT: taken[0].t, lastT: taken.at(-1).t, dropped: rec.state().dropped };
}
out.oddEvent = sampleFrom({ timeStamp: 5e12, rotationRate: { alpha: "x" } }, 100); // another clock, junk values

// --- the frame message with motion samples -----------------------------------------------------
{
  const motion = [
    { t: 1000.5, age: 3.25, rot: [0.5, -1.25, 2], accG: [0.125, -9.75, 0.25], acc: [0.5, 0.25, -0.125] },
    { t: 1017.25, age: NaN, rot: [1.5, 0, -2], accG: [0, -9.5, 0.5], acc: [NaN, NaN, NaN] },
  ];
  const frame = {
    faceFound: false, frameIndex: 7, presentedFrames: 9, tCallbackMs: 1020, tCaptureMs: 1001, tMediaMs: NaN,
    tSendMs: 1021, processingMs: 2, width: 720, height: 1280, landmarks: null, transform: null,
    patches: [{ r: 1, g: 2, b: 3, clipped: 0, count: 4 }], regions: [],
  };
  out.frameHex = Buffer.from(encodeFrame({ ...frame, motion })).toString("hex");
  out.frameNoMotionBytes = encodeFrame(frame).byteLength;
  const many = Array.from({ length: MAX_MOTION + 40 }, (_, i) => ({ ...motion[0], t: i }));
  const big = new DataView(encodeFrame({ ...frame, motion: many }));
  out.tooMany = { sent: big.getUint16(60, true), firstT: big.getFloat64(64 + 20, true), max: MAX_MOTION };
}

// --- the aiming aid ------------------------------------------------------------------------------
{
  // A face 300 px wide in a 720 x 1280 picture whose middle moves `perFrame` percent of its width per frame.
  const face = (cx) => {
    const L = new Float32Array(478 * 3);
    for (let i = 0; i < 478; i++) { L[3 * i] = cx; L[3 * i + 1] = 0.5; }
    L[3 * 234] = cx - 150 / 720; L[3 * 454] = cx + 150 / 720;
    return L;
  };
  const run = (perFrame, { lose = () => false, dtMs = 1000 / 30 } = {}) => {
    const meter = new AimMeter();
    let cx = 0.4;
    for (let i = 0; i < 90; i++) {
      cx += ((i % 2 ? 1 : -1) * (perFrame / 100) * 300) / 720; // back and forth, like a tremor
      meter.update(lose(i) ? null : face(cx), 720, 1280, i * dtMs);
    }
    const s = meter.state();
    return { ...s, text: aimText(s) };
  };
  out.aim = {
    still: run(0.1), moving: run(0.5), shaky: run(2), noFace: run(0.1, { lose: () => true }),
    halfLost: run(0.1, { lose: (i) => i % 4 < 2 }),
    // The same real movement seen at 15 frames a second (every other frame dropped) is not twice as "fast".
    slowFrames: run(0.2, { dtMs: 2000 / 30 }),
    limits: [STEADY_BELOW, SHAKY_ABOVE],
  };
  out.estimate = {
    none: estimateText(null, 0),
    old: estimateText({ status: "ok", bpm: 72, clarity: "clear" }, 5000),
    warming: estimateText({ status: "warming_up", seconds: 6.2, needed: 12 }, 100),
    clear: estimateText({ status: "ok", bpm: 99.6, snr_db: 8.5, clarity: "clear" }, 100),
    weak: estimateText({ status: "ok", bpm: 71.2, snr_db: 1, clarity: "weak" }, 100),
    unclear: estimateText({ status: "ok", bpm: 133, snr_db: -3, clarity: "unclear" }, 100),
    lost: estimateText({ status: "ok", bpm: null, problem: "face_lost" }, 100),
    silent: estimateText({ status: "no_frames" }, 100),
  };
}
console.log(JSON.stringify(out, (k, v) => (typeof v === "number" && Number.isNaN(v) ? "NaN" : v)));
