// PC viewer: live pulse waveforms and estimated heart rate from the server.
//
// The server sends results twice a second (each with the last 10 s of
// waveform). Between updates the charts keep scrolling smoothly: the newest
// sample is drawn at "how long ago it arrived" from the right edge.
//
// The pulse map (Phase 2) lives in pulsemap.js; this file passes it the
// "map" and "baselines" messages and the same staleness reasons as the rest.
// ?fixture=1 shows a demo map from web/viewer/fixtures/map-demo.json without
// a server connection (&state=stale or &state=warming, &view=..., &phase=0.3).

import { createPulseMap } from "./pulsemap.js";
import { headline, quality } from "./quality.js";

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const FIXTURE = params.has("fixture");
const LABELS = { forehead: "Forehead", cheek_right: "Right cheek", cheek_left: "Left cheek", face: "Whole face" };
const COLOURS = { forehead: "#ff7a3c", cheek_right: "#3cc8ff", cheek_left: "#78ff78", face: "#e6edf3" };
const WINDOW_S = 10;

let ws = null;
let method = "pos";
let latest = null; // last "results" message
let receivedAt = 0;
let lastMessageAt = performance.now(); // last results of any kind (for the watchdog)
const WATCHDOG_S = 3; // the server sends results twice a second; silence longer than this is suspicious
const rows = new Map(); // series name -> {el, canvas, scale}
const pulseMap = createPulseMap({
  send(msg) {
    if (ws?.readyState !== WebSocket.OPEN) return false;
    ws.send(JSON.stringify(msg));
    return true;
  },
  params,
});

// ---- connection ----------------------------------------------------------------

function connect() {
  ws = new WebSocket(`wss://${location.host}/ws/viewer`);
  ws.onmessage = (ev) => {
    let msg;
    try {
      msg = JSON.parse(ev.data);
    } catch {
      markStale("Unreadable data from the server: last reading shown, not live");
      return;
    }
    if (msg.type === "status") renderStatus(msg);
    else if (msg.type === "error") {
      showBanner(`<b>ERROR</b> ${escapeHtml(msg.message)}`);
      pulseMap.onServerError(msg.message); // e.g. a baseline that couldn't be saved
    }
    else if (msg.type === "results") {
      if (msg.recording && status.recording && msg.recording !== status.recording) return; // from a previous source
      lastMessageAt = performance.now();
      if (msg.status === "no_frames") renderNoFrames(msg);
      else if (msg.status === "error") markStale("The server could not compute results: last reading shown, not live");
      else {
        latest = msg;
        receivedAt = performance.now();
        renderResults(msg);
      }
    } else if (msg.type === "map") {
      if (msg.recording && status.recording && msg.recording !== status.recording) return; // from a previous source
      pulseMap.onMap(msg);
    } else if (msg.type === "baselines") pulseMap.onBaselines(msg);
  };
  ws.onopen = () => ws.send(JSON.stringify({ type: "set_method", method }));
  ws.onclose = () => {
    renderStatus({ ...status, type: "status", phone: "server unreachable", replay: undefined });
    setTimeout(connect, 1000);
  };
}

// ---- replay ------------------------------------------------------------------------

const known = new Set(); // recording names in the list

async function loadRecordings() {
  let items;
  try {
    items = await (await fetch("/api/recordings")).json();
  } catch {
    return;
  }
  const keep = $("rec").value;
  $("rec").replaceChildren(...items.map((r) => {
    const o = document.createElement("option");
    o.value = r.name;
    const mins = r.duration_s ? `${Math.floor(r.duration_s / 60)}:${String(Math.round(r.duration_s % 60)).padStart(2, "0")}` : "?";
    o.textContent = `${r.name} · ${mins} · ${r.simulated ? "simulator" : r.phone || "phone"}`;
    return o;
  }));
  known.clear();
  for (const r of items) known.add(r.name);
  if (known.has(keep)) $("rec").value = keep;
  $("play").disabled = items.length === 0;
}

$("play").addEventListener("click", () => {
  if (!$("rec").value || ws?.readyState !== WebSocket.OPEN) return;
  ws.send(JSON.stringify({ type: "replay", recording: $("rec").value, speed: Number($("speed").value) }));
});
$("stop").addEventListener("click", () => ws?.readyState === WebSocket.OPEN && ws.send(JSON.stringify({ type: "stop_replay" })));
$("rec").addEventListener("focus", loadRecordings);

function showBanner(html) {
  $("banner").innerHTML = html;
  $("banner").hidden = !html;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

const clock = (s) => (s == null ? "?" : `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`);

function replayBanner(replay) {
  if (status.phone !== "replaying" || !replay) return;
  if ([...$("speed").options].some((o) => Number(o.value) === replay.speed)) $("speed").value = String(replay.speed);
  showBanner(
    `<b>REPLAY</b> of ${escapeHtml(status.recording)} (${escapeHtml(status.device ?? "")}) · ` +
    `${clock(replay.position_s)} / ${clock(replay.duration_s)} at ${replay.speed}× · recorded data, not live`
  );
}

for (const button of $("methods").querySelectorAll("button")) {
  button.addEventListener("click", () => {
    method = button.dataset.method;
    markMethod();
    ws?.readyState === WebSocket.OPEN && ws.send(JSON.stringify({ type: "set_method", method }));
  });
}
function markMethod() {
  for (const b of $("methods").querySelectorAll("button")) b.classList.toggle("on", b.dataset.method === method);
}

// ---- status chips ---------------------------------------------------------------

let status = {};
const STALE_TEXT = {
  disconnected: "Phone disconnected: last reading shown, not live",
  "server unreachable": "Server unreachable: last reading shown, not live",
  "replay finished": "Replay finished: last reading shown",
  "replay stopped": "Replay stopped: last reading shown",
  "replay failed": "Replay failed (see the server window): last reading shown",
};

function renderStatus(s) {
  const previous = status.recording;
  status = s;
  if (previous && status.recording && previous !== status.recording) clearResults(); // a different source
  const replaying = status.phone === "replaying";
  document.querySelector("h1").textContent = replaying ? "Pulsescape · replay" : "Pulsescape · live";
  $("stop").hidden = !replaying;
  if (replaying) replayBanner(status.replay);
  else if ($("banner").textContent.startsWith("REPLAY")) showBanner("");
  if (status.recording && !known.has(status.recording)) loadRecordings(); // a new session appeared
  drawChips();
  if (STALE_TEXT[status.phone]) {
    const cutOff = status.replay?.outcome === "truncated" ? " (the recording was cut off at the end)" : "";
    if (latest?.status === "ok") markStale(STALE_TEXT[status.phone] + cutOff);
    else pulseMap.markStale(STALE_TEXT[status.phone] + cutOff); // a map can be on screen without heart-rate results
  }
}

// Old numbers must never look live: dim ALL of them (headline, patches,
// method table, timing, pulse map) and say why. Fresh results undo it
// (a fresh map undoes the map's).
function markStale(text) {
  document.body.classList.add("stale");
  $("quality").textContent = text;
  $("quality").className = "warn";
  pulseMap.markStale(text);
}

// Every few seconds: if the source is meant to be live but nothing has come
// for a while, the numbers on screen are old.
setInterval(() => {
  const silent = (performance.now() - lastMessageAt) / 1000;
  if (["connected", "replaying"].includes(status.phone) && latest?.status === "ok" && silent > WATCHDOG_S) {
    markStale(`No update from the server for ${silent.toFixed(0)} s: last reading shown, not live`);
  }
  pulseMap.watchdog(status.phone);
}, 1000);

// A different phone session or recording: the old numbers don't belong to it.
function clearResults() {
  latest = null;
  document.body.classList.remove("stale");
  $("rows").hidden = true;
  $("bpm").replaceChildren("–", Object.assign(document.createElement("small"), { textContent: "BPM" }));
  $("bpm").className = "dim";
  $("quality").textContent = "waiting for data";
  $("quality").className = "dim";
  $("compare").tBodies[0].replaceChildren();
  $("waiting").hidden = false;
  $("waiting").textContent = "Waiting for data…";
  pulseMap.clear();
}

function renderNoFrames(r) {
  const text = r.idle_s == null
    ? "Phone connected, waiting for its first frames…"
    : `No frames from the phone for ${r.idle_s.toFixed(0)} s (screen locked or page in the background?)`;
  if (latest?.status === "ok") markStale(`${text}: last reading shown, not live`);
  else {
    $("waiting").hidden = false;
    $("waiting").textContent = text;
  }
}

function chip(key, value, cls = "", fromResults = false) {
  const c = document.createElement("span");
  c.className = fromResults ? "chip result" : "chip"; // result chips dim with stale numbers
  const k = document.createElement("span");
  k.className = "k";
  k.textContent = key;
  const v = document.createElement("b");
  v.textContent = value;
  if (cls) v.className = cls;
  c.append(k, v);
  return c;
}

function drawChips() {
  const chips = [];
  const phone = status.phone ?? "waiting";
  if (phone.startsWith("replay")) {
    chips.push(chip("Replay", status.device ? `${phone} · ${status.device}` : phone, "accent"));
  } else {
    chips.push(chip("Phone", status.device ? `${phone} · ${status.device}` : phone, phone === "connected" ? "ok" : "bad"));
    if (status.recording) chips.push(chip("Recording", status.recording));
  }
  if (status.camera) {
    const locked = status.camera.locked.length ? status.camera.locked.join(", ") : "nothing";
    chips.push(chip("Camera locked", locked));
    if (status.camera.not_locked.includes("exposureMode")) chips.push(chip("Exposure", "automatic", "warn"));
    if (status.camera.portrait_blur) chips.push(chip("Portrait blur", "ON: turn off", "bad"));
  }
  const t = latest?.timing;
  if (t) {
    chips.push(chip("Frame rate", t.fps ? `${t.fps.toFixed(1)} fps` : "–", t.fps > 25 ? "ok" : "warn", true));
    chips.push(chip("Jitter", t.jitter_ms != null ? `${t.jitter_ms.toFixed(1)} ms` : "–", "", true));
    const lat = t.latency_p50_ms;
    chips.push(chip("Latency", lat != null ? `${lat.toFixed(lat < 10 ? 1 : 0)} ms` : "–", "", true));
    chips.push(chip("Missing (10 s)", String(t.missing_frames ?? "–"), t.missing_frames ? "warn" : "", true));
  }
  if (latest) {
    const face = latest.face_fraction;
    chips.push(chip("Face found", `${Math.round(face * 100)}%`, face > 0.9 ? "ok" : "warn", true));
  }
  if (latest?.common_jumps_recent) {
    chips.push(chip("Brightness/colour jumps (10 s)", String(latest.common_jumps_recent), "warn", true));
  }
  $("status").replaceChildren(...chips);
}

// ---- results ----------------------------------------------------------------------

// The big number and the line under it: the one rate the server says to show (its "shown":
// the 10 s reading when that is clear, otherwise the best guess from following the rate).
function showHeadline(r) {
  const h = headline(r);
  $("bpm").replaceChildren(h.bpm != null ? h.bpm.toFixed(0) : "–", Object.assign(document.createElement("small"), { textContent: "BPM" }));
  $("bpm").className = h.cls === "ok" ? "" : "dim";
  $("quality").textContent = h.text;
  $("quality").className = h.cls;
}

function renderResults(r) {
  drawChips();
  replayBanner(r.replay);
  if (r.status === "warming_up") {
    // A new session (or the face came back): clear the previous numbers.
    $("rows").hidden = true;
    showHeadline(r); // "collecting", or already a best guess from following the rate
    $("compare").tBodies[0].replaceChildren();
    $("waiting").hidden = false;
    const noFace = r.face_fraction < 0.5 ? " · no face found in most recent frames" : "";
    $("waiting").textContent = `Collecting face data… ${r.seconds} of ${r.needed} s${noFace}`;
    return;
  }
  $("waiting").hidden = true;
  $("rows").hidden = false;
  document.body.classList.remove("stale"); // fresh numbers
  method = r.method;
  markMethod();

  showHeadline(r);

  const body = Object.entries(r.compare).map(([m, v]) => {
    const tr = document.createElement("tr");
    tr.className = m === r.method ? "on" : "";
    for (const text of [m.toUpperCase(), v.bpm != null ? v.bpm.toFixed(1) : "–", v.snr_db != null ? `${v.snr_db.toFixed(1)} dB` : "–"]) {
      const td = document.createElement("td");
      td.textContent = text;
      tr.append(td);
    }
    return tr;
  });
  $("compare").tBodies[0].replaceChildren(...body);

  for (const [name, s] of Object.entries(r.series)) {
    const row = rowFor(name);
    const [, cls] = quality(s.snr_db);
    row.stats.innerHTML = "";
    const b = document.createElement("b");
    b.textContent = s.bpm != null ? `${s.bpm.toFixed(0)} BPM` : "–";
    b.className = cls;
    const extra = document.createElement("div");
    extra.className = "dim";
    extra.textContent = `SNR ${s.snr_db != null ? s.snr_db.toFixed(1) : "–"} dB · ${(s.pixels / 1000).toFixed(1)}k px`;
    row.stats.append(b, extra);
  }
}

function rowFor(name) {
  if (rows.has(name)) return rows.get(name);
  const el = document.createElement("div");
  el.className = "row";
  const label = document.createElement("div");
  label.className = "name";
  const dot = document.createElement("i");
  dot.style.background = COLOURS[name] ?? "#aaa";
  label.append(dot, LABELS[name] ?? name);
  const canvas = document.createElement("canvas");
  const stats = document.createElement("div");
  stats.className = "stats";
  el.append(label, canvas, stats);
  // Whole face last.
  if (name === "face") $("rows").append(el);
  else $("rows").insertBefore(el, rows.get("face")?.el ?? null);
  const row = { el, canvas, stats, scale: null };
  rows.set(name, row);
  return row;
}

// ---- smooth scrolling charts ------------------------------------------------------------

function draw() {
  if (latest?.status === "ok") {
    // Seconds of session time since the data arrived (a 4x replay moves 4x faster).
    const age = Math.min((performance.now() - receivedAt) / 1000, 1.0) * (latest.replay?.speed ?? 1);
    for (const [name, s] of Object.entries(latest.series)) drawWave(rowFor(name), s.wave, latest.fs, age, COLOURS[name]);
  }
  requestAnimationFrame(draw);
}

function drawWave(row, wave, fs, age, colour) {
  const c = row.canvas;
  const dpr = window.devicePixelRatio || 1;
  const w = Math.round(c.clientWidth * dpr);
  const h = Math.round(c.clientHeight * dpr);
  if (c.width !== w || c.height !== h) {
    c.width = w;
    c.height = h;
  }
  const ctx = c.getContext("2d");
  ctx.clearRect(0, 0, w, h);

  // Second grid lines, moving with the data.
  ctx.strokeStyle = "#1e2631";
  ctx.lineWidth = 1;
  for (let k = 0; k <= WINDOW_S + 1; k++) {
    const x = w - ((k + age) / WINDOW_S) * w;
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, h);
    ctx.stroke();
  }
  ctx.beginPath();
  ctx.moveTo(0, h / 2);
  ctx.lineTo(w, h / 2);
  ctx.stroke();

  if (!wave?.length) return;
  // Vertical scale follows the signal size: it grows quickly (so a big wave
  // isn't cut off) and shrinks slowly (so the picture doesn't pump).
  let peak = 0;
  for (const v of wave) peak = Math.max(peak, Math.abs(v));
  const target = Math.max(peak * 1.2, 0.02);
  if (row.scale == null) row.scale = target;
  else row.scale += (target - row.scale) * (target > row.scale ? 0.3 : 0.03);

  ctx.strokeStyle = colour;
  ctx.lineWidth = 1.6 * dpr;
  ctx.beginPath();
  const n = wave.length;
  for (let i = 0; i < n; i++) {
    const secondsAgo = (n - 1 - i) / fs + age;
    const x = w - (secondsAgo / WINDOW_S) * w;
    const y = h / 2 - (wave[i] / row.scale) * (h / 2 - 4 * dpr);
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  ctx.stroke();

  ctx.fillStyle = "#8b949e";
  ctx.font = `${11 * dpr}px system-ui, sans-serif`;
  ctx.fillText(`±${row.scale.toFixed(2)}%`, 4 * dpr, 13 * dpr);
}

// ---- development fixture: a demo pulse map without the server ---------------------------

async function loadFixture() {
  // ?fixture=1: the demo map; ?fixture=<name>: fixtures/<name>.json (any saved "map" message).
  const asked = params.get("fixture");
  const name = /^[a-z0-9-]+$/.test(asked) && asked !== "1" ? asked : "map-demo";
  let msg;
  try {
    msg = await (await fetch(`fixtures/${name}.json`)).json();
  } catch {
    showBanner(`<b>FIXTURE</b> could not load fixtures/${escapeHtml(name)}.json`);
    return;
  }
  showBanner(name === "map-demo"
    ? "<b>FIXTURE</b> demo pulse map made up from a known synthetic pattern (left side 0.8× the right, " +
      "pulse later towards the top): not a measurement, not connected to the server."
    : `<b>FIXTURE</b> saved map message fixtures/${escapeHtml(name)}.json: not live, not connected to the server.`);
  status = { type: "status", phone: "fixture", device: name === "map-demo" ? "demo data" : "saved map", recording: msg.recording };
  drawChips();
  $("waiting").textContent = "Fixture mode: no heart-rate results, only the demo pulse map.";
  const state = params.get("state");
  if (state === "warming") {
    pulseMap.onMap({ ...msg, status: "warming_up", seconds: 12.4, regions: [], symmetry: null, baseline: null });
    return;
  }
  pulseMap.onMap(msg);
  pulseMap.onBaselines({
    type: "baselines",
    items: [{ name: msg.baseline?.name ?? "demo", saved_at: "2026-01-02T08:15:00", confident_regions: 82 }, "rested-morning"],
    active: msg.baseline?.name ?? null,
  });
  if (state === "stale") renderStatus({ ...status, phone: "disconnected" });
}

markMethod();
loadRecordings();
if (FIXTURE) loadFixture();
else connect();
requestAnimationFrame(draw);
