// Runs the phone's lockCamera() against fake camera tracks and prints the
// results as JSON for tests/test_step3.py to check.
import { lockCamera } from "../web/phone/camera.js";

const BASE = { facingMode: "user", width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } };

// Behaves like Safari: constraint sets it can't honour are skipped silently,
// and a call without the size request falls back to a default resolution.
class FakeTrack {
  constructor({ caps, settings, honours, throwsOn = [] }) {
    this.caps = caps;
    this.settings = { ...settings };
    this.honours = new Set(honours);
    this.throwsOn = new Set(throwsOn);
    this.calls = [];
  }
  getCapabilities() {
    return this.caps;
  }
  getSettings() {
    return { ...this.settings };
  }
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
    if (!c.width) Object.assign(this.settings, { width: 640, height: 480 }); // Safari default
    for (const set of c.advanced ?? []) {
      for (const [key, value] of Object.entries(set)) {
        if (!this.honours.has(key)) continue;
        this.settings[key] = typeof value === "object" && value.min !== undefined ? value.min : value;
      }
    }
  }
}

const settings = {
  width: 720, height: 1280, frameRate: 30,
  exposureMode: "continuous", exposureTime: 16.7,
  whiteBalanceMode: "continuous", colorTemperature: 5200,
};

// A: exposure honoured, white balance silently ignored, no focus control.
const a = new FakeTrack({
  caps: {
    exposureMode: ["continuous", "manual"], exposureTime: { min: 1, max: 333 },
    whiteBalanceMode: ["continuous", "manual"], frameRate: { min: 1, max: 60 },
  },
  settings,
  honours: ["exposureMode", "exposureTime", "frameRate"],
});
const reportA = await lockCamera(a, BASE);

// B: exposure only continuous; focus only single-shot; frame-rate lock throws.
const b = new FakeTrack({
  caps: { exposureMode: ["continuous"], focusMode: ["continuous", "single-shot"], frameRate: { min: 1, max: 30 } },
  settings: { ...settings, focusMode: "continuous" },
  honours: ["focusMode"],
  throwsOn: ["frameRate"],
});
const reportB = await lockCamera(b, BASE);

process.stdout.write(
  JSON.stringify({
    a: { attempts: reportA.attempts, after: reportA.after, callsWithoutSize: a.calls.filter((c) => !c.width).length },
    b: { attempts: reportB.attempts, after: reportB.after, callsWithoutSize: b.calls.filter((c) => !c.width).length },
  })
);
