// Runs the phone's camera-control code (web/phone/camera.js) against fake
// cameras and prints the results as JSON for tests/test_camera_controls.py.
import { readFileSync } from "node:fs";
import { controlsFor, facingOf, formatValue, lockCamera, setControl, watchSettings } from "../web/phone/camera.js";

const BASE = { facingMode: "environment", width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } };

// Behaves like Safari: applyConstraints REPLACES everything asked before (a
// control that isn't repeated falls back to its default); a setting the
// camera can't do is skipped without an error; some throw.
class FakeTrack {
  constructor({ label = "", caps, defaults, honours, throwsOn = [], torchReadsBack = true, mustComeBeforeLocks = [] }) {
    this.label = label;
    this.caps = caps;
    this.defaults = { ...defaults };
    this.settings = { ...defaults };
    this.honours = new Set(honours);
    this.throwsOn = new Set(throwsOn);
    this.torchReadsBack = torchReadsBack;
    // Controls this camera only obeys when they come EARLIER in the list than
    // any mode lock (an iPhone's rear camera and zoom).
    this.mustComeBeforeLocks = new Set(mustComeBeforeLocks);
    this.calls = [];
  }
  getCapabilities() { return this.caps; }
  getSettings() { return { ...this.settings }; }
  async applyConstraints(c) {
    this.calls.push(c);
    for (const set of c.advanced ?? []) {
      for (const key of Object.keys(set)) {
        if (this.throwsOn.has(key)) {
          const err = new Error(`cannot set ${key}`);
          err.name = "OverconstrainedError";
          throw err;
        }
      }
    }
    const next = { ...this.defaults }; // everything not asked for again goes back to its default
    if (!c.width) Object.assign(next, { width: 640, height: 480 });
    let lockSeen = false;
    for (const set of c.advanced ?? []) {
      for (const [key, value] of Object.entries(set)) {
        if (!this.honours.has(key)) continue;
        if (lockSeen && this.mustComeBeforeLocks.has(key)) continue;
        if (key === "torch" && !this.torchReadsBack) continue; // the light goes on, but the setting still reads false
        next[key] = typeof value === "object" && value.min !== undefined ? value.min : value;
      }
      if (Object.keys(set).some((key) => /Mode$/.test(key))) lockSeen = true;
    }
    this.settings = next;
  }
}

// What an iPhone reported for its front camera.
const iphoneFront = {
  aspectRatio: { max: 4032, min: 0.000248015873015873 }, backgroundBlur: [false], deviceId: "299C",
  facingMode: ["user"], focusDistance: { min: 0.2 }, frameRate: { max: 60, min: 1 }, groupId: "8DC5",
  height: { max: 4032, min: 1 }, powerEfficient: [false], whiteBalanceMode: ["manual", "continuous"],
  width: { max: 4032, min: 1 }, zoom: { max: 10, min: 1 },
};
const iphoneFrontSettings = {
  aspectRatio: 0.5625, backgroundBlur: false, deviceId: "299C", facingMode: "user", frameRate: 30, groupId: "8DC5",
  height: 1280, powerEfficient: false, whiteBalanceMode: "manual", width: 720, zoom: 1,
};

// A rear camera with more to offer (what a browser may report: torch as plain true, steps, an unknown control).
const rearCaps = {
  deviceId: "REAR", facingMode: ["environment"], width: { min: 1, max: 4032 }, height: { min: 1, max: 3024 },
  frameRate: { min: 1, max: 60 }, zoom: { min: 0.5, max: 15 }, torch: true,
  focusMode: ["continuous", "manual"], focusDistance: { min: 0.1, max: 10, step: 0.1 },
  exposureMode: ["continuous", "manual"], exposureTime: { min: 1, max: 333, step: 1 },
  whiteBalanceMode: ["continuous", "manual"], colorTemperature: { min: 2500, max: 8000, step: 50 },
  someNewThing: { min: 0, max: 1 },
};
const rearDefaults = {
  width: 1280, height: 720, frameRate: 30, facingMode: "environment", zoom: 1, torch: false, focusMode: "continuous",
  focusDistance: 2, exposureMode: "continuous", exposureTime: 16.7, whiteBalanceMode: "continuous", colorTemperature: 5200,
};
const rear = () => {
  const track = new FakeTrack({
    label: "Back Camera", caps: rearCaps, defaults: rearDefaults,
    honours: ["zoom", "torch", "focusMode", "focusDistance", "exposureMode", "exposureTime", "frameRate"], // not white balance
    throwsOn: ["colorTemperature"],
  });
  return { track, base: BASE, sets: new Map() };
};

const out = {};
out.iphoneFront = controlsFor(iphoneFront, iphoneFrontSettings);
out.rear = controlsFor(rearCaps, rearDefaults);

// Set zoom, then the torch: the zoom must survive (applyConstraints replaces everything).
{
  const cam = rear();
  const zoom = await setControl(cam, "zoom", 3);
  const torch = await setControl(cam, "torch", true);
  out.zoomThenTorch = { zoom, torch, settings: cam.track.getSettings(), lastCall: cam.track.calls.at(-1), callsWithoutSize: cam.track.calls.filter((c) => !c.width).length };
  // ...and through the automatic lock, which then holds too when the zoom changes again.
  const report = await lockCamera(cam.track, cam.base, cam.sets);
  const afterLock = cam.track.getSettings();
  const zoom2 = await setControl(cam, "zoom", 5);
  out.withLock = {
    attempts: report.attempts.map((a) => [a.control, a.result]), afterLock, zoom2,
    afterZoom2: cam.track.getSettings(), sets: [...cam.sets.keys()],
  };
  // A control that sits inside a lock's setting (exposure time inside the exposure lock) is changed there, once.
  const exposure = await setControl(cam, "exposureTime", 8);
  out.insideLock = { exposure, sets: Object.fromEntries(cam.sets), settings: cam.track.getSettings() };
}
// Ignored and refused settings are reported as such and not kept.
{
  const cam = rear();
  await setControl(cam, "zoom", 2);
  const ignored = await setControl(cam, "whiteBalanceMode", "manual");
  const refused = await setControl(cam, "colorTemperature", 4000);
  out.failures = { ignored, refused, sets: [...cam.sets.keys()], zoomStill: cam.track.getSettings().zoom };
}
// The iPhone's rear camera ignored a zoom listed after the lock's settings: a control chosen
// after the lock must still take, and the lock must still hold.
{
  const cam = rear();
  cam.track.mustComeBeforeLocks = new Set(["zoom", "torch"]);
  const report = await lockCamera(cam.track, cam.base, cam.sets);
  const zoom = await setControl(cam, "zoom", 2.45);
  const torch = await setControl(cam, "torch", true);
  const zoomAgain = await setControl(cam, "zoom", 3.55);
  out.afterLockOrder = {
    locked: report.attempts.filter((a) => a.result === "locked").map((a) => a.control), zoom, torch, zoomAgain,
    settings: cam.track.getSettings(), order: (cam.track.calls.at(-1).advanced ?? []).map((set) => Object.keys(set)[0]),
  };
}
// Safari's torch can't be read back: report "sent", keep it switched on.
{
  const cam = rear();
  cam.track.torchReadsBack = false;
  const torch = await setControl(cam, "torch", true);
  out.torchUnconfirmed = { torch, kept: cam.sets.has("torch") };
}
// The watcher: a change made on purpose (then resync) is not reported; one the camera makes by itself is.
{
  const cam = rear();
  const seen = [];
  const watcher = watchSettings(cam.track, (changes) => seen.push(changes), 20);
  await setControl(cam, "zoom", 4);
  watcher.resync();
  await new Promise((r) => setTimeout(r, 70));
  const afterOwnChange = seen.length;
  cam.track.settings.exposureTime = 20.1; // auto-exposure moves
  await new Promise((r) => setTimeout(r, 70));
  const afterAuto = [...seen];
  watcher.stop();
  cam.track.settings.exposureTime = 25;
  await new Promise((r) => setTimeout(r, 70));
  out.watcher = { afterOwnChange, afterAuto, afterStop: seen.length };
}
out.facing = [
  facingOf({ label: "", getSettings: () => ({ facingMode: "environment" }) }),
  facingOf({ label: "Back Telephoto Camera", getSettings: () => ({}) }),
  facingOf({ label: "Front Camera", getSettings: () => ({}) }),
  facingOf({ label: "USB webcam", getSettings: () => ({}) }),
];
// Everything the iPhone reported about its camera must be printable (a range with no
// upper end once stopped the page from starting).
{
  const iphone = JSON.parse(readFileSync(new URL("./fixtures_iphone_front_camera.json", import.meta.url), "utf8"));
  out.formats = Object.fromEntries(Object.entries(iphone.capabilities).map(([name, value]) => [name, formatValue(value)]));
  out.formatsOdd = [undefined, null, {}, { max: 3 }, { min: 1, max: 10.123 }, 0.30000000000000004, [true, false], "manual"].map(formatValue);
}
console.log(JSON.stringify(out));
