// The camera: open one (front, rear, or a particular rear lens), find out
// which controls Safari exposes for it, let the owner set them, lock what can
// be locked, and watch for automatic changes.
//
// Why lock? The camera's auto-exposure and auto-white-balance constantly
// nudge brightness and colour. Those nudges are often bigger than the pulse
// itself (well under one brightness level), so any we can't stop, we at least
// want to log, to tell them apart from real signal later.
//
// The video stays on the phone: only numbers derived from it are sent.

let resumeHooked = false;

/**
 * Open a camera and show it in `video`. Which one: `deviceId` (one entry of
 * listCameras(), e.g. a particular rear lens) if given, else `facing`:
 * "user" = front, "environment" = rear (Safari picks the lens).
 * Returns { stream, track, base, sets }; `sets` holds the control settings
 * in force (see setControl).
 */
export async function openCamera(video, { width, height, fps, facing = "user", deviceId = null }) {
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error("camera API unavailable (the page must be opened over https)");
  }
  // Kept so every later applyConstraints() repeats it: applyConstraints
  // REPLACES all constraints, and without these Safari may fall back to a
  // default resolution (or another camera).
  const base = {
    ...(deviceId ? { deviceId: { exact: deviceId } } : { facingMode: facing }),
    width: { ideal: width },
    height: { ideal: height },
    frameRate: { ideal: fps },
  };
  const stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: base });
  video.srcObject = stream;
  await video.play();

  // Safari pauses camera video while the page is hidden; resume on return.
  if (!resumeHooked) {
    resumeHooked = true;
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") video.play().catch(() => {});
    });
  }

  const track = stream.getVideoTracks()[0];
  return { stream, track, base, sets: new Map() };
}

/** Switch a camera off (before opening another: iOS runs one at a time). */
export function closeCamera(camera) {
  for (const track of camera.stream.getTracks()) track.stop();
}

/**
 * The cameras the browser offers: [{ deviceId, label }]. Names are only
 * given once camera permission has been granted, so call it after
 * openCamera(). On an iPhone, Safari lists the rear lenses separately
 * (wide, ultra wide, telephoto) plus combined ones that change lens by
 * themselves as you zoom; which exactly depends on the phone.
 */
export async function listCameras() {
  const devices = await navigator.mediaDevices.enumerateDevices();
  return devices
    .filter((d) => d.kind === "videoinput")
    .map((d, i) => ({ deviceId: d.deviceId, label: d.label || `Camera ${i + 1}` }));
}

/** "user" (front), "environment" (rear) or null if the browser doesn't say. */
export function facingOf(track) {
  const facing = track.getSettings?.().facingMode;
  if (facing === "user" || facing === "environment") return facing;
  if (/back|rear|environment/i.test(track.label ?? "")) return "environment";
  if (/front|user|facetime/i.test(track.label ?? "")) return "user";
  return null;
}

// ---------------------------------------------------------------------------
// Controls: whatever this camera offers, as things the owner can set.

// Not controls (identity and size; size has its own menu on the page).
const NOT_CONTROLS = new Set([
  "deviceId", "groupId", "facingMode", "aspectRatio", "width", "height", "frameRate", "resizeMode", "powerEfficient",
]);
// Shown in this order, with plain names; anything else Safari offers follows, under its own name.
const KNOWN_CONTROLS = [
  ["zoom", "Zoom"],
  ["torch", "Torch (the light next to the rear camera)"],
  ["focusMode", "Focus"],
  ["focusDistance", "Focus distance (m)"],
  ["exposureMode", "Exposure"],
  ["exposureTime", "Exposure time"],
  ["exposureCompensation", "Exposure compensation"],
  ["iso", "ISO (sensor gain)"],
  ["whiteBalanceMode", "White balance"],
  ["colorTemperature", "Colour temperature (K)"],
  ["brightness", "Brightness"],
  ["contrast", "Contrast"],
  ["saturation", "Saturation"],
  ["sharpness", "Sharpness"],
  ["backgroundBlur", "Portrait blur (alters skin pixels: keep off)"],
];

/**
 * What can be set on a camera, from what it says about itself.
 * capabilities: track.getCapabilities(); settings: track.getSettings().
 * Returns [{ name, label, kind, value, ... }] with kind
 *   "range"    a number between min and max (in steps of step),
 *   "choice"   one of options (e.g. focus "continuous" or "manual"),
 *   "toggle"   on or off,
 *   "readonly" offered but with nothing to choose (shown for information).
 */
export function controlsFor(capabilities, settings) {
  const names = [
    ...KNOWN_CONTROLS.map(([name]) => name).filter((name) => name in capabilities),
    ...Object.keys(capabilities).filter((name) => !NOT_CONTROLS.has(name) && !KNOWN_CONTROLS.some(([k]) => k === name)).sort(),
  ];
  const labels = new Map(KNOWN_CONTROLS);
  return names.map((name) => {
    const cap = capabilities[name];
    const control = { name, label: labels.get(name) ?? name, value: settings[name] };
    if (cap === true || (Array.isArray(cap) && cap.includes(true) && cap.includes(false))) {
      return { ...control, kind: "toggle", value: settings[name] === true };
    }
    if (Array.isArray(cap) && cap.length > 1 && cap.every((v) => typeof v === "string")) {
      return { ...control, kind: "choice", options: cap };
    }
    if (cap && typeof cap === "object" && !Array.isArray(cap) && Number.isFinite(cap.min) && Number.isFinite(cap.max) && cap.max > cap.min) {
      // Safari gives no step for zoom: a hundredth of the range, rounded to a tidy number.
      const step = Number.isFinite(cap.step) && cap.step > 0 ? cap.step : tidyStep((cap.max - cap.min) / 100);
      return { ...control, kind: "range", min: cap.min, max: cap.max, step, value: Number.isFinite(settings[name]) ? settings[name] : cap.min };
    }
    return { ...control, kind: "readonly", offers: cap };
  });
}

/**
 * A capability or setting as short text: a number, a list of choices, or a
 * range. Cameras report ranges with one end missing (the iPhone's front
 * camera gives its focus distance as "0.2 or more"), so neither end is
 * taken for granted.
 */
export function formatValue(v) {
  if (v === undefined || v === null) return "–";
  if (Array.isArray(v)) return v.map((item) => formatValue(item)).join(", ");
  if (typeof v === "number") return String(+v.toFixed(2));
  if (typeof v === "object") {
    const lo = Number.isFinite(v.min) ? +v.min.toFixed(2) : null;
    const hi = Number.isFinite(v.max) ? +v.max.toFixed(2) : null;
    if (lo !== null && hi !== null) return `${lo}–${hi}`;
    if (lo !== null) return `${lo} or more`;
    if (hi !== null) return `up to ${hi}`;
    return JSON.stringify(v);
  }
  return String(v);
}

function tidyStep(raw) {
  const power = 10 ** Math.floor(Math.log10(raw));
  const lead = raw / power;
  return (lead >= 5 ? 5 : lead >= 2 ? 2 : 1) * power;
}

/**
 * Set one control (e.g. "zoom" to 3) and report what the camera did:
 *   { result: "set", value }      the camera now reports the value asked for,
 *   { result: "sent", value }     accepted, but this control can't be read back
 *                                 reliably (Safari's torch), so it's unconfirmed,
 *   { result: "ignored", value }  accepted without error but nothing changed
 *                                 (browsers skip what they can't do, silently),
 *   { result: "error", detail }   refused.
 * camera: from openCamera(). Every setting in force is kept in camera.sets
 * and re-sent each time, because applyConstraints REPLACES everything: a
 * zoom set earlier would otherwise be lost when the torch is switched on, or
 * when lockCamera() runs.
 */
export async function setControl(camera, name, value) {
  const { track, base, sets } = camera;
  const previous = new Map(sets);
  // One control may already sit inside another's setting (a locked exposure
  // mode carries its exposure time): change it there rather than twice.
  let placed = false;
  for (const [key, set] of sets) {
    if (key !== name && name in set) {
      sets.set(key, { ...set, [name]: value });
      placed = true;
    }
  }
  if (!placed && sets.has(name)) sets.set(name, { [name]: value }); // keeps its place in the order
  if (!placed && !sets.has(name)) {
    // A control chosen for the first time goes AHEAD of the automatic lock's
    // settings (after any controls chosen earlier). The camera works through
    // the list in order, and the iPhone this was built on (rear camera)
    // ignored a zoom that came after the white-balance lock, but accepted the
    // same zoom when it came before it.
    const all = [...sets];
    const firstLock = all.findIndex(([key]) => LOCK_KEYS.has(key));
    all.splice(firstLock < 0 ? all.length : firstLock, 0, [name, { [name]: value }]);
    sets.clear();
    for (const [key, set] of all) sets.set(key, set);
  }
  const restore = () => {
    sets.clear();
    for (const [key, set] of previous) sets.set(key, set);
  };
  try {
    await track.applyConstraints({ ...base, advanced: [...sets.values()] });
  } catch (err) {
    restore();
    await track.applyConstraints({ ...base, advanced: [...sets.values()] }).catch(() => {});
    return { result: "error", detail: `${err.name}: ${err.message}`, value: track.getSettings()[name] };
  }
  const now = track.getSettings()[name];
  if (name === "torch") return { result: "sent", value }; // Safari's read-back of the torch is unreliable
  const same = typeof value === "number" ? Math.abs(now - value) <= Math.max(1e-6, Math.abs(value) * 0.02) : now === value;
  if (!same) {
    restore(); // it didn't take: don't keep asking for it
    return { result: "ignored", value: now };
  }
  return { result: "set", value: now };
}

// Mode controls we try to lock, and the setting that holds their current value.
const MODE_LOCKS = [
  { control: "exposureMode", value: "exposureTime" },
  { control: "whiteBalanceMode", value: "colorTemperature" },
  { control: "focusMode", value: "focusDistance" },
];

// The names lockCamera() files its settings under in camera.sets.
const LOCK_KEYS = new Set([...MODE_LOCKS.map((lock) => lock.control), "frameRate"]);

// Settings worth watching for automatic changes after locking.
export const WATCHED_SETTINGS = [
  "width", "height", "frameRate", "exposureMode", "exposureTime", "exposureCompensation",
  "iso", "whiteBalanceMode", "colorTemperature", "focusMode", "focusDistance", "zoom", "torch",
  "backgroundBlur", "powerEfficient",
];

/**
 * Probe and lock. Call once the face has been in view for a few seconds, so
 * auto-exposure has settled on the face before it is frozen.
 * Returns a report for the server (and the on-screen table).
 * sets: the settings already in force (camera.sets: the owner's zoom, torch,
 * ...); they are re-sent with every attempt, and each lock that takes is
 * added, so later setControl() calls keep the locks too.
 */
export async function lockCamera(track, base, sets = new Map()) {
  const capabilities = track.getCapabilities ? track.getCapabilities() : {};
  const supported = navigator.mediaDevices?.getSupportedConstraints?.() ?? {};
  const before = track.getSettings();
  const attempts = [];
  // The settings in force, minus any earlier setting of the control being tried now.
  const others = (control) => [...sets].filter(([key]) => key !== control).map(([, set]) => set);

  const tryApply = async (control, set, check) => {
    try {
      await track.applyConstraints({ ...base, advanced: [...others(control), set] });
    } catch (err) {
      attempts.push({ control, requested: set, result: "error", detail: `${err.name}: ${err.message}` });
      await track.applyConstraints({ ...base, advanced: [...sets.values()] }).catch(() => {}); // undo
      return;
    }
    const now = track.getSettings();
    if (check(now)) {
      sets.set(control, set);
      attempts.push({ control, requested: set, result: "locked" });
    } else {
      // Advanced constraints that can't be met are skipped silently, so the
      // only way to know is to read the settings back.
      attempts.push({ control, requested: set, result: "ignored", detail: `still ${JSON.stringify(now[control])}` });
    }
  };

  for (const { control, value } of MODE_LOCKS) {
    const modes = capabilities[control];
    if (!Array.isArray(modes) || modes.length === 0) {
      attempts.push({ control, result: "unsupported" });
      continue;
    }
    // "manual" holds a fixed value; "single-shot" adjusts once, then holds.
    const mode = modes.includes("manual") ? "manual" : modes.includes("single-shot") ? "single-shot" : null;
    if (!mode) {
      attempts.push({ control, result: "not lockable", detail: `modes: ${modes.join(", ")}` });
      continue;
    }
    const set = { [control]: mode };
    if (mode === "manual" && before[value] !== undefined) set[value] = before[value]; // freeze current value
    await tryApply(control, set, (now) => now[control] === mode);
  }

  // Frame rate: iOS lowers it in dim light to brighten the image, which would
  // change our sampling rate mid-measurement. Pin it to the current rate.
  const fps = Math.round(before.frameRate || 30);
  if (capabilities.frameRate || supported.frameRate) {
    await tryApply("frameRate", { frameRate: { min: fps, max: fps } }, (now) => Math.round(now.frameRate) === fps);
  } else {
    attempts.push({ control: "frameRate", result: "unsupported" });
  }

  const after = track.getSettings();
  if (after.width !== before.width || after.height !== before.height) {
    attempts.push({
      control: "resolution",
      result: "changed",
      detail: `${before.width}x${before.height} -> ${after.width}x${after.height}`,
    });
  }
  return { type: "camera_report", capabilities, supported, before, after, attempts, webcodecs: await probeWebCodecs() };
}

/**
 * Report watched settings that change on their own (auto-exposure etc.).
 * Returns { stop, resync }: stop() when the camera is closed; resync() right
 * after the owner changed a setting on purpose, so that isn't reported as
 * the camera changing by itself.
 */
export function watchSettings(track, onChange, intervalMs = 1000) {
  let last = pick(track.getSettings());
  const timer = setInterval(() => {
    const now = pick(track.getSettings());
    const changes = {};
    for (const key of Object.keys(now)) {
      if (JSON.stringify(now[key]) !== JSON.stringify(last[key])) changes[key] = [last[key], now[key]];
    }
    if (Object.keys(changes).length) onChange(changes);
    last = now;
  }, intervalMs);
  return {
    stop: () => clearInterval(timer),
    resync: () => {
      last = pick(track.getSettings());
    },
  };
}

function pick(settings) {
  const out = {};
  for (const key of WATCHED_SETTINGS) if (settings[key] !== undefined) out[key] = settings[key];
  return out;
}

// WebCodecs could give raw frames with exact capture timestamps. Safari may
// offer it only inside a Worker, so check both places. (Information only.)
async function probeWebCodecs() {
  const result = {
    window: {
      MediaStreamTrackProcessor: typeof MediaStreamTrackProcessor !== "undefined",
      VideoFrame: typeof VideoFrame !== "undefined",
    },
    worker: null,
  };
  try {
    const src =
      "postMessage({ MediaStreamTrackProcessor: typeof MediaStreamTrackProcessor !== 'undefined'," +
      " VideoFrame: typeof VideoFrame !== 'undefined' })";
    const url = URL.createObjectURL(new Blob([src], { type: "text/javascript" }));
    const worker = new Worker(url);
    result.worker = await new Promise((resolve) => {
      worker.onmessage = (e) => resolve(e.data);
      worker.onerror = () => resolve(null);
      setTimeout(() => resolve(null), 2000);
    });
    worker.terminate();
    URL.revokeObjectURL(url);
  } catch {
    result.worker = null;
  }
  return result;
}
