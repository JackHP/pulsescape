// The phone's own movement, from its gyroscope and accelerometer.
//
// Why: a hand-held, zoomed-in camera shakes, and the shake moves the face in
// the picture far more than a heartbeat changes its colour. The face
// tracker sees that movement only afterwards, blurred and a little late.
// The phone's motion sensors measure the camera's turning directly, about
// 60 times a second, so the PC can tell "the camera moved" from "the blood
// moved" (and take the first out of the colour signals).
//
// What is collected: only the sensor numbers, each with the phone-clock
// time at which it arrived (the same clock the frame times use). They ride
// along with the next frame message (protocol.js). No sound, no location.
//
// iPhone Safari hands these out only after the person allows it, and the
// question may only be asked in direct response to a tap: so start() must
// be called first thing in the Start button's click handler.

const MAX_PENDING = 512; // if frames stop flowing, keep at most this many samples waiting (8 s)
const TURN_OVER_MS = 1000; // the phone's turning is averaged over this long...
const TURN_MIN_SAMPLES = 10; // ...and needs at least this many samples in it (the sensors give about 60 a second)
const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : NaN);

/**
 * One browser "devicemotion" event -> one sample for the frame message.
 * now: the page's clock (performance.now()) when the event was received.
 *   t     when it arrived, ms
 *   age   ms between the browser stamping the event and its arrival (NaN if
 *         the event's own time is on another clock or missing)
 *   rot   turning rate, degrees per second, about the phone's x, y, z axes
 *         (the browser's alpha, beta, gamma, in that order; on the iPhone
 *         alpha is the x axis, measured: see pulsescape/protocol.py)
 *   accG  acceleration including gravity, m/s^2, along x, y, z
 *   acc   the same with gravity taken out by the phone (NaN if not given)
 */
export function sampleFrom(event, now) {
  const r = event.rotationRate ?? {};
  const g = event.accelerationIncludingGravity ?? {};
  const a = event.acceleration ?? {};
  const age = now - event.timeStamp;
  return {
    t: now,
    age: age >= 0 && age < 1000 ? age : NaN,
    rot: [num(r.alpha), num(r.beta), num(r.gamma)],
    accG: [num(g.x), num(g.y), num(g.z)],
    acc: [num(a.x), num(a.y), num(a.z)],
  };
}

/**
 * target: where "devicemotion" events arrive (window); now: the clock;
 * Sensor: the browser's DeviceMotionEvent (undefined where there is none).
 * All three can be replaced in tests.
 */
export function createMotionRecorder({
  target = globalThis.window,
  now = () => performance.now(),
  Sensor = globalThis.DeviceMotionEvent,
} = {}) {
  let pending = [];
  let status = "off"; // off | asking | on | silent | denied | unsupported | error
  let detail = "";
  let total = 0;
  let firstAt = NaN;
  let lastAt = NaN;
  let dropped = 0;
  // How fast the phone itself turned over the last second: [time, degrees a second] per sample.
  // Only for the screen (is it the PHONE that shakes, or the face's outline that jitters?).
  let recent = [];

  const onMotion = (event) => {
    const t = now();
    const s = sampleFrom(event, t);
    // A phone without the sensors still fires events, with nothing in them.
    if (!s.rot.some(Number.isFinite) && !s.accG.some(Number.isFinite)) return;
    if (s.rot.every(Number.isFinite)) {
      recent.push([t, Math.hypot(s.rot[0], s.rot[1], s.rot[2])]); // the size of the turning, whatever its axis
      while (recent.length && t - recent[0][0] > TURN_OVER_MS) recent.shift();
    }
    if (pending.length >= MAX_PENDING) {
      pending.shift();
      dropped++;
    }
    pending.push(s);
    if (total++ === 0) firstAt = t;
    lastAt = t;
    status = "on";
  };

  return {
    /**
     * Ask (iPhone: shows "allow motion access?") and start listening.
     * Call it synchronously from a tap. Resolves to the status: "silent"
     * (allowed, or no question needed, but no sample has arrived yet: it
     * turns "on" with the first one), "denied", "unsupported" or "error".
     */
    async start() {
      if (status === "on" || status === "silent" || status === "asking") return status;
      if (typeof Sensor === "undefined" || !target?.addEventListener) {
        status = "unsupported";
        return status;
      }
      try {
        if (typeof Sensor.requestPermission === "function") {
          status = "asking";
          const answer = await Sensor.requestPermission();
          if (answer !== "granted") {
            status = "denied";
            detail = String(answer);
            return status;
          }
        }
        target.addEventListener("devicemotion", onMotion);
        if (status !== "on") status = "silent";
      } catch (err) {
        status = "error";
        detail = `${err?.name ?? "Error"}: ${err?.message ?? err}`;
      }
      return status;
    },
    stop() {
      target?.removeEventListener?.("devicemotion", onMotion);
      pending = [];
      recent = [];
      status = "off";
    },
    /** The samples received since the last call, oldest first (they go into the next frame message). */
    take() {
      const out = pending;
      pending = [];
      return out;
    },
    /**
     * For the status line and the PC's log. rateHz: samples a second so far (NaN before two samples).
     * turn: how fast the phone turned over the last second, degrees a second, averaged (NaN when
     * the sensors gave too little in that second to say: off, not allowed, or silent). As
     * measured: 0.1 to 0.4 on a tripod, 6 in a hand standing still, 13 to 28
     * in a hand while walking.
     */
    state() {
      const rateHz = total > 1 && lastAt > firstAt ? ((total - 1) * 1000) / (lastAt - firstAt) : NaN;
      const t = now();
      const lately = recent.filter(([at]) => t - at <= TURN_OVER_MS);
      const turn = lately.length >= TURN_MIN_SAMPLES ? lately.reduce((sum, [, v]) => sum + v, 0) / lately.length : NaN;
      return { status, detail, total, rateHz, dropped, turn };
    },
  };
}
