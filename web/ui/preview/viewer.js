// The new desktop screen, while it is being built.
//
// LIVE by default: it listens to the server like the working viewer at
// /viewer/ does (which is untouched), and shows the phone, the simulator or a
// replay. It sends the server only what you press in Setup (replay, stop, the
// method, saving or choosing a baseline) and nothing on connecting.
//
//   S         setup: a recording to replay, the method, a baseline to compare
//             with, and the face's shape (the mask, or a 3D scan of your face)
//   A         before / after: the baseline's face beside the face of now
//   P         paper / graphite        B   the builder's row
//   ?demo=1   the still from step 1: made-up demo data, no connection.
//             Keys 1 2 3 4 = the four states, F = a flag drops (face lost).
//
// Live: the split numeral, its state ladder, the three flag windows, the note,
// the methods' scale, the face (the pulse map, on the mask or on your scan),
// the recorder band (with a mark where the face was lost or the light
// jumped) and the builder's row.

import { createFlags } from "/ui/flags.js";
import { STATES, createLadder, createNumeral } from "/ui/numeral.js";
import { clock, clockText, flagsFrom, noteFrom, numeralFrom } from "/ui/reading.js";
import {
  FLUSH, VIEWS, beatAt, createFace3D, isWeak, mapContext, parseObj, pumpAt, regionColour, regionValue, rgbCss, scaleGradientCss,
  slowPhase,
} from "/viewer/face3d.js";
import { linkTurns, sharedRange } from "/viewer/pair.js";
import { createRecorder } from "/viewer/recorder.js";
import { regionPaint } from "/viewer/scanface.js";
import { createScanPanel } from "/viewer/scanpanel.js";

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const finite = (v) => typeof v === "number" && Number.isFinite(v);
const hexRgb = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255);
const DEMO = params.get("demo") === "1";

// ---- one fixed drawing, scaled to the window ------------------------------------------------

function fit() {
  const s = Math.min(innerWidth / 1920, innerHeight / 1080);
  $("stage").style.transform = `translate(${(innerWidth - 1920 * s) / 2}px, ${(innerHeight - 1080 * s) / 2}px) scale(${s})`;
}
addEventListener("resize", fit);
fit();

// ---- what the page is set to (keys, or the address) -----------------------------------------

const show = {
  paper: params.get("paper") === "1",
  builder: params.get("builder") === "1",
  pair: false, // before / after: two faces (key A, or ?pair=1; turned on below, once the page is drawn)
  view: VIEWS[params.get("view")] ? params.get("view") : "flush",
  // demo only:
  state: STATES.includes(params.get("state")) ? params.get("state") : "clear",
  flag: params.get("flag") === "1",
};
const fixedPhase = params.has("phase") ? Number(params.get("phase")) : null; // for stills

const SHORT = { flush: "Pulse", strength: "Strength", timing: "Timing", confidence: "Trust", symmetry: "Left / right", change: "Change", animation: "Slow motion" };
const TITLE = {
  flush: "Pulse on the face, exaggerated", strength: "Pulse strength", timing: "Pulse arrival",
  confidence: "Trust in each region", symmetry: "Left side against right", change: "Change against the baseline",
  animation: "Average heartbeat, slowed down",
};
const SAYS = {
  flush: "Red flushes with each heartbeat, far more than in reality. Blue pulses less than the rest of this face.",
  strength: "How much of the skin's brightness changes with each heartbeat.",
  timing: "When the pulse arrives, against the average of the whole face.",
  confidence: "How far each region's estimate can be trusted.",
  symmetry: "Each region compared with its mirror region on the other side of the face.",
  change: "Now against the saved baseline.",
  animation: "The average heartbeat of each region, slowed down.",
};
// the two ends of each view's colour scale, in a word or two (the caption says the rest)
const ENDS = {
  strength: ["weaker", "stronger"], timing: ["earlier", "later"], confidence: ["low", "high"],
  symmetry: ["weaker side", "stronger side"], change: ["weaker", "stronger"], animation: ["lighter", "darker"],
};
const PLAIN = hexRgb("#c9c6bf"); // not measured (and, under the hatch, measured but not trusted)
const LANES = [["forehead", "Forehead"], ["cheek_left", "Left cheek"], ["cheek_right", "Right cheek"], ["face", "Whole face"]];

// ---- the parts ----------------------------------------------------------------------------

const flags = createFlags($("flags"), ["source", "face", "data"]);
const numeral = createNumeral($("numeral"));
const ladder = createLadder($("ladder"));
const recorder = createRecorder($("recorder"), { lanes: LANES.map((l) => l[1]), seconds: DEMO ? 12 : 10 });

const [regionsJson, objText] = await Promise.all([
  fetch("/shared/regions.json").then((r) => r.json()),
  fetch("/shared/canonical_face_model.obj").then((r) => r.text()),
]);
const regions = regionsJson.regions;
const ids = regions.map((r) => r.id);
await document.fonts.load('600 14px "Archivo"').catch(() => {});

const obj = parseObj(objText);
let face = null;
let scan = null; // Setup's "face shape": the generic mask, or a 3D scan of your own face (web/viewer/scanpanel.js)
try {
  face = await createFace3D($("face3d"), { obj, regions, features: regionsJson.features });
  scan = createScanPanel({ face, obj, regions, features: regionsJson.features, onShape: () => {}, params,
    hatch: 6 * Math.min(window.devicePixelRatio || 1, 2), // the same stripes as on the mask (face3d.js)
    twin: () => before.face }); // before / after: the scan is shown on both faces
} catch (err) {
  console.error(err);
  $("caption").querySelector(".value").textContent = `3D face unavailable (${err?.message ?? err}).`;
}

for (const name of ["flush", "strength", "timing", "confidence", "symmetry", "change", "animation"]) {
  const b = Object.assign(document.createElement("button"), { textContent: SHORT[name] });
  b.dataset.view = name;
  b.addEventListener("click", () => { show.view = name; render(); });
  $("views").append(b);
}

// ---- what is on screen right now: filled in by the demo or by the server's messages --------------

const EMPTY = mapContext(null);
const scene = {
  numeral: { state: "collecting", bpm: null, reading: null, collected: null, old: false },
  ladder: "collecting", // which state's name is lit (null: none)
  flags: { source: null, face: null, data: null },
  note: "",
  ctx: EMPTY, // the pulse map on the face
  mapOld: false, // ...and whether it is the last one, kept and dimmed
  methods: [], // [{ name, bpm }]: each method's own 10 s reading
  builder: [], // [[name, value]]
};

// ---- before and after: a second face, drawn from the saved baseline ----------------------------
// "Before" is the baseline chosen in Setup: one pulse map kept on the PC under a name. Its face
// stands beside the face of now, turned alike and coloured on the same scale (web/viewer/pair.js).

const before = {
  face: null, // the second 3D face (made the first time it is asked for)
  link: null, // keeps the two turned alike
  ctx: EMPTY, // the baseline's map
  name: null, // which baseline that is
  savedAt: null,
  failed: false, // it could not be read
};
let activeBaseline = null; // the baseline the server compares with (null: none chosen)
let lastLandmarks = null; // the face's shape now: the "before" face is given the same one

/**
 * A baseline's map, as the "before" face shows it. In the view "Change" it is the thing
 * everything is compared with: against itself it has changed by nothing, so the regions it
 * trusts get the middle of the scale (and the others stay "not trusted").
 */
function asBefore(map, name) {
  const itself = map.regions.filter((r) => r.confidence >= 0.5).map((r) => ({ id: r.id, change: 0, change_err: 0, significant: true }));
  return mapContext({ ...map, baseline: { name, compare: { regions: itself } } });
}

/** Fetch the chosen baseline's map for the "before" face (again whenever baselines change). */
async function loadBefore() {
  if (DEMO || !show.pair) return;
  const name = activeBaseline;
  if (!name) {
    Object.assign(before, { ctx: EMPTY, name: null, savedAt: null, failed: false });
    return render();
  }
  let saved = null;
  try {
    const r = await fetch(`/api/baselines/${encodeURIComponent(name)}`);
    if (r.ok) saved = await r.json();
  } catch { /* not reachable: said below */ }
  if (name !== activeBaseline) return; // another one was chosen meanwhile
  Object.assign(before, saved?.map
    ? { ctx: asBefore(saved.map, name), name, savedAt: saved.saved_at ?? null, failed: false }
    : { ctx: EMPTY, name, savedAt: null, failed: true });
  render();
}

function beforeSays() {
  if (DEMO) return "demo data: the same face, its left like its right";
  if (!activeBaseline) return "No baseline is chosen. Pick one in Setup.";
  if (before.failed) return `“${activeBaseline}” could not be read.`;
  if (before.name !== activeBaseline || !before.ctx.ok) return `Reading “${activeBaseline}”.`;
  const at = typeof before.savedAt === "string" ? before.savedAt.slice(0, 16).replace("T", " ") : "";
  const today = new Date().toLocaleDateString("sv"); // like 2026-01-02
  return `“${before.name}”${at ? `, saved ${at.startsWith(today) ? at.slice(11) : at}` : ""}`;
}

async function setPair(on) {
  show.pair = on;
  render(); // (the second canvas gets its place before a face is made in it)
  if (on && face && !before.face) {
    try {
      before.face = await createFace3D($("face3dbefore"), { obj, regions, features: regionsJson.features });
      before.link = linkTurns(face, before.face);
      before.face.onPick((k) => { picked = k; pickedBefore = true; renderRegion(); });
      if (lastLandmarks) before.face.setShape(lastLandmarks);
      scan?.twinChanged();
    } catch (err) {
      console.error(err);
    }
  }
  if (on) await loadBefore();
  render();
}

// ---- the region under the pointer: its numbers, in a place that is always there ---------------

let picked = -1;
let pickedBefore = false; // ...on the "before" face
function renderRegion() {
  const from = show.pair && pickedBefore ? before.ctx : scene.ctx;
  const r = picked >= 0 ? from.byId.get(ids[picked]) : null;
  const pm = (v, e, digits, unit) => (finite(v) ? `${v.toFixed(digits)}${finite(e) ? ` ± ${e.toFixed(digits)}` : ""} ${unit}` : "–");
  const rows = [
    ["Region", r ? (show.pair ? `${r.id}, ${pickedBefore ? "before" : "now"}` : r.id) : "–"],
    ["Strength", r ? pm(r.strength, r.strength_err, 2, "%") : "–"],
    ["Arrives", r ? pm(r.delay_ms, r.delay_err_ms, 0, "ms") : "–"],
    ["Trust", r && finite(r.confidence) ? r.confidence.toFixed(2) : "–"],
    // weak: not trusted only because there is little pulse to follow (face3d.js isWeak)
    ["", r && isWeak(r) ? "measured well, pulses less than the rest" : r?.reasons?.length ? r.reasons.join(", ") : ""],
  ];
  $("region").replaceChildren(...rows.map(([k, v]) => {
    const row = Object.assign(document.createElement("div"), { className: "row" });
    row.append(Object.assign(document.createElement("span"), { className: "engraved", textContent: k }),
      Object.assign(document.createElement("span"), { className: "value", textContent: v }));
    return row;
  }));
}
face?.onPick((k) => { picked = k; pickedBefore = false; renderRegion(); });

// ---- the face ------------------------------------------------------------------------------

const start = performance.now();
const mapBpm = () => (finite(scene.ctx.map?.bpm) && scene.ctx.map.bpm > 0 ? scene.ctx.map.bpm : 60);
/** How many heartbeats have gone by (a fraction: 3.25 = a quarter into the fourth). */
const beatsNow = (now) => (finite(fixedPhase) ? 3 + fixedPhase : ((now - start) / 1000) * (mapBpm() / 60));
const facePhase = (now) => (show.view === "animation" && !finite(fixedPhase) ? slowPhase(now, start, 2) : beatsNow(now) % 1);

/** The colour scale in use: one map's own, or with two faces the wider of the two (pair.js says why). */
const currentRange = () => sharedRange(show.view, show.pair ? [scene.ctx.map, before.ctx.map] : [scene.ctx.map]);

/** One map on one face (the mask). */
function paintMask(target, ctx, range, phase, plain) {
  const colours = [];
  const hatched = [];
  for (const id of ids) {
    const v = regionValue(show.view, id, ctx, phase);
    hatched.push(v.kind === "low"); // measured, but not trusted: plain, with the hatch over it
    colours.push(v.kind === "value" ? regionColour(show.view, id, ctx, range, phase) : v.kind === "low" ? plain : null);
  }
  target.setColours(colours, hatched, plain);
}

/** One map as paint for a scan of your own face. */
function scanPaints(ctx, range, phase) {
  const pump = pumpAt(ctx.beat, phase);
  return ids.map((id) => {
    const p = regionPaint(show.view, id, ctx, range, phase, pump);
    return p.grey ? { rgb: [0, 0, 0], a: 0, grey: 1 } : p; // not trusted: no grey paint, the hatch marks it
  });
}

function paint(phase) {
  if (!face) return;
  const range = currentRange();
  const plain = show.view === "flush" ? FLUSH.skin : PLAIN;
  const two = show.pair && before.face;
  paintMask(face, scene.ctx, range, phase, plain);
  if (two) paintMask(before.face, before.ctx, range, phase, plain);
  // a matched scan is on screen: the same maps, painted on your own face
  if (scan?.active()) scan.paint(scanPaints(scene.ctx, range, phase), two ? scanPaints(before.ctx, range, phase) : null);
}

function renderKey() {
  const view = VIEWS[show.view];
  const row = (style, cls, text) => `<div class="row"><span class="sw ${cls}" style="${style}"></span><span class="engraved">${text}</span></div>`;
  let html = "";
  if (show.view === "flush") {
    html += row(`background:${rgbCss(FLUSH.red)}`, "", "Pulses") + row(`background:${rgbCss(FLUSH.blue)}`, "", "Pulses less than the rest");
  } else {
    const range = currentRange();
    const ends = range.ticks?.length ? [range.format(range.ticks[0]), range.format(range.ticks.at(-1))] : ["", ""];
    html += `<div class="bar" style="background:${scaleGradientCss(view.scale)}"></div>
      <div class="ends engraved"><span>${ENDS[show.view][0]}</span><span>${ENDS[show.view][1]}</span></div>
      <div class="ends num"><span>${ends[0]}</span><span>${ends[1]}</span></div>`;
  }
  html += row("", "hatch", "Measured, not trusted") + row(`background:${rgbCss(show.view === "flush" ? FLUSH.skin : PLAIN)}`, "", "Not measured");
  $("key").innerHTML = html; // (only this file's own words and numbers: nothing from the server)
}

// ---- the scale under the numeral: each method's own reading on one scale ------------------------

let scaleFrom = 64; // the scale's left end, beats a minute
function renderScale() {
  // Each method on its own row with its name in a fixed column, so the names
  // never collide however close the numbers are. Under the rows one scale of
  // beats a minute.
  const X0 = 96, X1 = 548;
  const centre = scene.numeral.bpm ?? scene.numeral.reading;
  // A window of 16 beats a minute. It stays where it is until the rate comes within 3 of
  // either end, and only then re-centres (in steps of 4): a rate wandering by a few beats
  // moves its own tick, not the whole scale.
  if (finite(centre) && (centre < scaleFrom + 3 || centre > scaleFrom + 13)) scaleFrom = Math.round((centre - 8) / 4) * 4;
  const lo = scaleFrom;
  const x = (v) => X0 + ((v - lo) / 16) * (X1 - X0);
  const names = scene.methods.length ? scene.methods : [{ name: "POS" }, { name: "CHROM" }, { name: "GREEN" }];
  let s = "";
  names.slice(0, 3).forEach((m, k) => {
    const y = 14 + k * 28;
    s += `<text class="engraved small" x="0" y="${y + 4}">${m.name}</text>
      <line x1="${X0}" x2="${X1}" y1="${y}" y2="${y}" stroke="var(--engrave)" stroke-dasharray="1 5"/>`;
    if (finite(m.bpm) && m.bpm >= lo && m.bpm <= lo + 16) {
      s += `<line x1="${x(m.bpm)}" x2="${x(m.bpm)}" y1="${y - 8}" y2="${y + 8}" stroke="var(--${scene.numeral.old ? "old" : "figure"})" stroke-width="2"/>`;
    }
  });
  const base = 98;
  s += `<line x1="${X0}" x2="${X1}" y1="${base}" y2="${base}" stroke="var(--label)"/>`;
  for (let v = lo; v <= lo + 16; v++) {
    const major = v % 4 === 0;
    s += `<line x1="${x(v)}" x2="${x(v)}" y1="${base}" y2="${base + (major ? 10 : 5)}" stroke="var(--label)"/>`;
    if (major) s += `<text class="num" x="${x(v)}" y="${base + 27}" text-anchor="middle">${v}</text>`;
  }
  $("scale").innerHTML = `<style>
      #scale .engraved { fill: var(--label); } #scale .small { font-size: 14px; }
      #scale .num { fill: var(--old); font: 500 14px var(--font); font-variant-numeric: tabular-nums; }
    </style>${s}`;
}

// ---- drawing everything that is not redrawn every frame -------------------------------------------

function render() {
  document.documentElement.dataset.paper = show.paper ? "1" : "0";
  recorder.readInk();
  numeral.set(scene.numeral);
  ladder.set(scene.ladder);
  for (const name of ["source", "face", "data"]) flags.set(name, scene.flags[name]);
  $("note").querySelector(".value").textContent = scene.note;
  $("face").classList.toggle("is-old", scene.mapOld);
  $("face").dataset.pair = show.pair ? "1" : "0";
  $("pair").setAttribute("aria-pressed", String(show.pair));
  $("saybefore").querySelector(".value").textContent = show.pair ? beforeSays() : "";
  for (const b of $("views").children) b.classList.toggle("on", b.dataset.view === show.view);
  $("caption").querySelector(".engraved").textContent = TITLE[show.view];
  const baseline = scene.ctx.map?.baseline?.name;
  $("caption").querySelector(".value").textContent = show.view !== "change" ? SAYS[show.view]
    : baseline ? `Now against the baseline “${baseline}”.` : "No baseline is chosen. Pick one in Setup.";
  renderKey();
  renderScale();
  renderRegion();
  renderScrub();
  $("builder").classList.toggle("on", show.builder);
  $("builder").replaceChildren(...scene.builder.map(([k, v]) => {
    const span = Object.assign(document.createElement("span"), { textContent: k });
    span.append(Object.assign(document.createElement("b"), { textContent: v }));
    return span;
  }));
}

// ---- every frame: the face's colours and the recorder band ------------------------------------

// What a flag concerns stops where it was: the face when its map is old, the band when
// nothing is arriving. Each keeps the moment it stopped at (null while it runs).
let faceFrozenAt = null;
let bandFrozenAt = null;
const hold = (held, stop, now = performance.now()) => (stop ? held ?? now : null);
let traces = () => ({ waves: [] }); // what the recorder draws at a moment: set by the demo or by live data

function frame(now) {
  if (show.pair) before.link?.sync(); // the two faces stay turned alike
  paint(facePhase(faceFrozenAt ?? now));
  recorder.draw(traces(bandFrozenAt ?? now));
  requestAnimationFrame(frame);
}

// ---- setup: a sheet laid over the reading (it takes no room of its own, so nothing shifts) ---------

let socket = null; // the connection to the server, while there is one
const sending = () => socket?.readyState === WebSocket.OPEN;

async function loadRecordings() {
  let items;
  try {
    items = await (await fetch("/api/recordings")).json();
  } catch {
    return;
  }
  const keep = $("rec").value;
  $("rec").replaceChildren(...items.map((r) => {
    const mins = r.duration_s ? `${Math.floor(r.duration_s / 60)}:${String(Math.round(r.duration_s % 60)).padStart(2, "0")}` : "no length yet";
    return Object.assign(document.createElement("option"), {
      value: r.name, textContent: `${r.name.replace(/_(\d\d)-(\d\d)-(\d\d)$/, " $1:$2:$3")}, ${mins}, ${r.simulated ? "simulator" : r.phone || "phone"}`,
    });
  }));
  if (items.some((r) => r.name === keep)) $("rec").value = keep;
}

function renderSheet() {
  const open = !$("sheet").hidden;
  $("setup").setAttribute("aria-expanded", String(open));
  const replaying = status.phone === "replaying";
  $("play").disabled = DEMO || !sending() || !$("rec").value;
  $("stop").disabled = !replaying || !sending();
  $("sourcesaid").textContent = DEMO ? "Demo: no connection." : sending() ? "" : "Not connected.";
  for (const b of $("methods").children) {
    b.setAttribute("aria-pressed", String(b.dataset.method === latest?.method));
    b.disabled = !sending();
  }
  $("baselinesel").disabled = $("baselinesave").disabled = !sending();
}

// ---- the method, and baselines (a saved map to compare later maps with) ---------------------------
// A baseline is one pulse map kept on the PC under a name ("before"). While one is chosen, the
// server sends with every new map how each region differs from it, and the view "Change" shows it.

const NAME_RULE = /^[A-Za-z0-9][A-Za-z0-9 _-]{0,39}$/; // the server's rule (a baseline's name becomes a file name)
let asked = null; // what was last asked of the server about baselines: "save" | "use"
const baselineSays = (text) => ($("baselinenote").textContent = text);

for (const b of $("methods").children) {
  b.addEventListener("click", () => sending() && socket.send(JSON.stringify({ type: "set_method", method: b.dataset.method })));
}
$("baselinesel").addEventListener("change", () => {
  const name = $("baselinesel").value || null;
  if (!sending()) return baselineSays("Not connected: nothing changed.");
  socket.send(JSON.stringify({ type: "use_baseline", name }));
  asked = "use";
  baselineSays(name ? "Asked the server to compare with it." : "Turning the comparison off.");
});
$("baselinesave").addEventListener("click", () => {
  const name = $("baselinename").value.trim();
  if (!NAME_RULE.test(name)) return baselineSays("A name: letters, digits, spaces, - or _, 40 at most.");
  if (!scene.ctx.ok || scene.mapOld || !finite(scene.ctx.map?.bpm)) return baselineSays("Saving needs a live map with a heartbeat.");
  if (!sending()) return baselineSays("Not connected: not saved.");
  socket.send(JSON.stringify({ type: "save_baseline", name }));
  asked = "save";
  baselineSays("Saving this map.");
});

function onBaselines(msg) {
  const items = (Array.isArray(msg?.items) ? msg.items : []).map((it) => (typeof it === "string" ? { name: it } : it)).filter((it) => typeof it?.name === "string" && it.name);
  const active = msg?.active ?? null;
  activeBaseline = active;
  loadBefore(); // (it may also have been saved again under the same name)
  $("baselinesel").replaceChildren(
    Object.assign(document.createElement("option"), { value: "", textContent: "none" }),
    ...items.map((it) => Object.assign(document.createElement("option"), {
      value: it.name, textContent: it.saved_at ? `${it.name}, saved ${String(it.saved_at).slice(0, 16).replace("T", " ")}` : it.name,
    })),
  );
  $("baselinesel").value = active ?? "";
  if (asked === "save") baselineSays("Saved. Choose it above to compare with it.");
  else if (asked === "use") baselineSays(active ? "Comparing with it from the next map on." : "Comparison off.");
  asked = null;
}
function openSheet(open) {
  $("sheet").hidden = !open;
  if (open && !DEMO) loadRecordings().then(renderSheet);
  renderSheet();
}
$("setup").addEventListener("click", () => openSheet($("sheet").hidden));
$("done").addEventListener("click", () => openSheet(false));
$("rec").addEventListener("change", renderSheet);
$("play").addEventListener("click", () => {
  if (!sending() || !$("rec").value) return;
  socket.send(JSON.stringify({ type: "replay", recording: $("rec").value, speed: Number($("speed").value) }));
  openSheet(false); // back to the reading: the source window shows the replay's clock
});
$("stop").addEventListener("click", () => sending() && socket.send(JSON.stringify({ type: "stop_replay" })));

// ---- the slider: where in the recording the replay is ------------------------------------------
// Dragging it asks the server to replay from that moment. The server first feeds itself the
// minute before it (all that the reading, the face and the band are ever worked out from), so
// what then appears is what a replay from the start shows at that moment. While the handle is
// held, the time beside it follows the hand; the server is asked once the hand rests, and again
// on letting go. With the slider in focus, the arrow keys step 5 seconds.

const SCRUB_REST_MS = 150; // the hand counts as resting after this long without moving
const SCRUB_ANSWER_MS = 3000; // the server answers a jump at once; after this long, stop waiting
// asked: where the server was last asked to go, until it says it is there. rested: where it was sent while the handle is still held.
const scrub = { held: false, timer: null, asked: null, askedAt: 0, rested: null };
const tenth = (seconds) => Math.round(seconds * 10) / 10;

const replayLength = () => {
  const length = DEMO ? null : status.replay?.duration_s;
  return finite(length) && length > 0 && status.recording ? length : null;
};

function renderScrub() {
  const el = $("scrubber");
  const length = replayLength();
  const on = length != null && sending();
  $("scrub").classList.toggle("on", on);
  el.disabled = !on;
  if (!on) {
    scrub.held = false;
    $("scrubat").textContent = $("scrubend").textContent = "";
    $("scrubdone").style.width = "0";
    return;
  }
  if (Number(el.max) !== length) el.max = String(length);
  if (scrub.asked != null && performance.now() - scrub.askedAt > SCRUB_ANSWER_MS) scrub.asked = null;
  // The replay's own clock comes with the results, twice a second (the status only has where it started).
  // A recording that ran out is at its end (its clock is only sent every half second).
  const told = status.phone === "replay finished" ? length
    : (results?.replay?.run === status.replay.run ? results.replay : status.replay).position_s;
  const at = scrub.held ? Number(el.value) : Math.min(scrub.asked ?? told ?? 0, length);
  if (!scrub.held) el.value = String(at);
  $("scrubat").textContent = clock(at);
  $("scrubend").textContent = clock(length);
  $("scrubdone").style.width = `${(at / length) * 100}%`;
}

function jumpTo(seconds) {
  clearTimeout(scrub.timer);
  const length = replayLength();
  if (length == null || !sending()) return;
  const at = tenth(Math.max(0, Math.min(seconds, length)));
  socket.send(JSON.stringify({ type: "replay", recording: status.recording, speed: status.replay.speed ?? 1, start_s: at }));
  scrub.asked = at;
  scrub.askedAt = performance.now();
}

$("scrubber").addEventListener("input", () => { // the handle is moving
  scrub.held = true;
  clearTimeout(scrub.timer);
  scrub.timer = setTimeout(() => {
    scrub.rested = tenth(Number($("scrubber").value));
    jumpTo(scrub.rested);
  }, SCRUB_REST_MS);
  renderScrub();
});
$("scrubber").addEventListener("change", () => { // let go
  clearTimeout(scrub.timer);
  const at = tenth(Number($("scrubber").value));
  if (at !== scrub.rested) jumpTo(at); // (the hand rested here before letting go: the replay is already there)
  scrub.held = false;
  scrub.rested = null;
  renderScrub();
});
$("scrubber").addEventListener("keydown", (ev) => {
  const step = { ArrowLeft: -5, ArrowDown: -5, ArrowRight: 5, ArrowUp: 5 }[ev.key];
  if (!step) return;
  ev.preventDefault(); // (the browser's own step is a tenth of a second)
  const told = results?.replay?.run === status.replay?.run ? results.replay : status.replay;
  jumpTo((scrub.asked ?? told?.position_s ?? 0) + step);
  renderScrub();
});

addEventListener("keydown", (ev) => {
  if (ev.ctrlKey || ev.metaKey || ev.altKey) return;
  // typing in a control is not a shortcut (the slider is not typed in: it keeps the focus after a drag)
  if (["SELECT", "INPUT", "TEXTAREA"].includes(ev.target?.tagName) && ev.target.type !== "range") return;
  const k = ev.key.toLowerCase();
  if (k === "s") return openSheet($("sheet").hidden);
  if (k === "a") return void setPair(!show.pair);
  if (k === "p") show.paper = !show.paper;
  else if (k === "b") show.builder = !show.builder;
  else if (DEMO && "1234".includes(k) && k) show.state = STATES[Number(k) - 1];
  else if (DEMO && k === "f") show.flag = !show.flag;
  else return;
  if (DEMO) demoScene();
  render();
});

// ---- DEMO: made-up data, so the look can be judged without a phone ---------------------------------
// The face is the demo map (web/viewer/fixtures/map-demo.json); the traces are that map's
// average heartbeats played round and round; the methods' readings are examples.

let demoMap = null;
let demoCtx = EMPTY;
let demoLanes = [];
function demoScene() {
  const bpm = Math.round(demoMap.bpm);
  const live = show.state !== "collecting";
  const apart = { collecting: null, "best guess": -6, likely: 2, clear: 0 }[show.state];
  scene.numeral = { state: show.state, bpm: live ? bpm : null, reading: apart == null ? null : bpm + apart, old: show.flag,
    collected: { seconds: 8, needed: demoMap.needed } };
  scene.ladder = show.state;
  scene.flags = { source: "DEMO DATA", face: show.flag ? "FACE LOST 4 s" : null, data: null };
  scene.note = show.flag ? "Face lost. Showing the last reading, dimmed." : "Demo data: a made-up face, weaker on its left.";
  scene.ctx = live ? demoCtx : EMPTY; // no map while collecting
  scene.mapOld = show.flag;
  scene.methods = live ? [{ name: "POS", bpm }, { name: "CHROM", bpm: bpm + 1 }, { name: "GREEN", bpm: bpm - 2 }] : [];
  scene.builder = [["fps", "–"], ["jitter", "–"], ["latency", "–"], ["missing", "–"], ["face found", "–"],
    ["SNR", `${demoMap.reference_snr_db.toFixed(1)} dB`], ["method", "POS"], ["camera lock", "–"]];
  faceFrozenAt = hold(faceFrozenAt, show.flag);
  bandFrozenAt = hold(bandFrozenAt, show.flag);
}

/** The demo's "before": the same made-up face with its weaker left side given the right side's numbers. */
function demoBefore(map) {
  const byId = new Map(map.regions.map((r) => [r.id, r]));
  const mirror = (r) => (r.id.startsWith("L") && byId.get(`R${r.id.slice(1)}`)) || r;
  return { ...map, baseline: null, regions: map.regions.map((r) => ({ ...mirror(r), id: r.id })) };
}

async function startDemo() {
  demoMap = await fetch("/viewer/fixtures/map-demo.json").then((r) => r.json());
  demoCtx = mapContext(demoMap);
  before.ctx = asBefore(demoBefore(demoMap), "demo");
  // each lane: the average beat (32 points) of the trusted regions in that part of the face
  const parts = [
    (r) => r.centre[1] > 5 && Math.abs(r.centre[0]) < 5,
    (r) => r.side === "left" && r.centre[1] < 1 && r.centre[1] > -4 && Math.abs(r.centre[0]) > 2.5,
    (r) => r.side === "right" && r.centre[1] < 1 && r.centre[1] > -4 && Math.abs(r.centre[0]) > 2.5,
    () => true,
  ];
  demoLanes = parts.map((pick) => {
    const beats = regions.filter(pick).map((r) => demoCtx.byId.get(r.id)).filter((r) => r?.confidence >= 0.5 && Array.isArray(r.beat)).map((r) => r.beat);
    return beats.length ? beats[0].map((_, i) => beats.reduce((sum, b) => sum + b[i], 0) / beats.length) : null;
  });
  const fs = 30;
  const beatsPerS = demoMap.bpm / 60;
  traces = (now) => {
    const beats = beatsNow(now);
    const n = recorder.seconds * fs + 1;
    const waves = demoLanes.map((beat, k) => beat && Array.from({ length: n }, (_, i) => {
      const at = beats - ((n - 1 - i) / fs) * beatsPerS; // which heartbeat, and how far into it
      return beatAt(beat, at) * (1 + 0.12 * Math.sin((at / beatsPerS) * 0.86 + k)); // a slow swell, so the strip is not a stamp
    }));
    return { waves, fs, age: 0, old: show.flag, events: show.flag ? [{ age: 4, text: "FACE LOST" }] : [] };
  };
  demoScene();
  render();
}

// ---- LIVE: the server's messages ------------------------------------------------------------------
// Three kinds matter here, as in the working viewer (web/viewer/viewer.js):
//   status    where the data comes from (a phone, a replay, nothing)
//   results   twice a second: the heart rate, its state, and the last 10 s of each trace
//   map       every few seconds: the pulse map of the face

let status = {};
let results = null; // the last "results" message of any kind (decides the flags)
let latest = null; // the last one with traces (status "ok")
let receivedAt = 0; // when `latest` arrived
let lastMessageAt = performance.now();
let lastNumeral = null; // the last reading that had a rate: kept, dimmed, when the rate goes away
let lastNumeralAt = ""; // ...and the clock time it was shown at
let numeralAt = 0; // the numeral moves at most once a second (its halves slide, they should not jitter)
let mapPaused = false; // the server says: no new map right now (the last one is kept, dimmed)
// What happened, for the band's events lane: a mark at the moment a face or data flag dropped.
let events = []; // [{ at: when (page time, ms), text }]
const flagKind = { face: null, data: null }; // the flag now down in each window, without its seconds
// After a jump within a recording, the next results and the next map are the first of another moment.
const afterJump = { results: false, map: false };

function jumped(replay) { // the replay starts again somewhere in its recording (the slider)
  events = []; // the band's marks belong to the moments before
  afterJump.results = afterJump.map = true;
  if (results?.replay) results = { ...results, replay }; // (the source window's clock goes there at once)
  scrub.asked = null; // the server has said where it is
}

function forget() { // a different phone session or recording: the old numbers do not belong to it
  results = latest = lastNumeral = null;
  mapPaused = false;
  events = [];
  scene.ctx = EMPTY;
  picked = -1;
  face?.setShape(null);
  before.face?.setShape(null);
  lastLandmarks = null;
}

function liveScene() {
  const silentS = (performance.now() - lastMessageAt) / 1000;
  const f = flagsFrom({ status, results, silentS });
  const arriving = status.phone === "connected" || status.phone === "replaying";
  for (const name of ["face", "data"]) {
    const kind = f[name]?.replace(/ \d+ s$/, "") ?? null; // "FACE LOST 4 s" -> "FACE LOST"
    if (kind && kind !== flagKind[name]) events.push({ at: performance.now(), text: kind });
    flagKind[name] = kind;
  }
  let n = numeralFrom(results);
  if (!results && !arriving) n = { ...n, state: null }; // nothing is coming: that is not "collecting"
  if (n.has) {
    lastNumeral = n;
    lastNumeralAt = clockText(new Date());
  }
  // No rate right now (face lost, source stopped): the last one stays, dimmed; the flags say why.
  const keepLast = (!n.has && n.state !== "collecting") || f.old;
  const shown = keepLast && lastNumeral ? { ...lastNumeral, old: true } : { ...n, old: false };
  const now = performance.now();
  if (now - numeralAt >= 1000 || shown.state !== scene.numeral.state || shown.old !== scene.numeral.old) {
    scene.numeral = shown;
    numeralAt = now;
  }
  scene.ladder = shown.old ? lastNumeral.state : n.state;
  scene.flags = f;
  scene.note = noteFrom(f, shown.old ? null : n, shown.old, lastNumeralAt);
  scene.mapOld = scene.ctx !== EMPTY && (f.old || mapPaused);
  const compare = latest?.compare ?? {};
  scene.methods = Object.entries(compare).filter(([name]) => /^[a-z0-9]{1,8}$/i.test(name)) // (the names go into the drawing as text)
    .map(([name, v]) => ({ name: name.toUpperCase(), bpm: v?.bpm ?? null }));
  const t = latest?.timing;
  const num = (v, digits, unit) => (finite(v) ? `${v.toFixed(digits)} ${unit}` : "–");
  scene.builder = [
    ["fps", num(t?.fps, 1, "")], ["jitter", num(t?.jitter_ms, 1, "ms")], ["latency", num(t?.latency_p50_ms, 0, "ms")],
    ["missing", t?.missing_frames != null ? String(t.missing_frames) : "–"],
    ["face found", finite(latest?.face_fraction) ? `${Math.round(latest.face_fraction * 100)} %` : "–"],
    ["SNR", num(latest?.series?.face?.snr_db, 1, "dB")], ["method", (latest?.method ?? "–").toUpperCase()],
    ["camera lock", status.camera ? (status.camera.locked?.length ? status.camera.locked.join(", ") : "nothing") : "–"],
  ];
  faceFrozenAt = hold(faceFrozenAt, scene.mapOld, now);
  bandFrozenAt = hold(bandFrozenAt, f.old, now);
}

function onMessage(msg) {
  if (msg.type === "status") {
    if (status.recording && msg.recording && status.recording !== msg.recording) forget();
    else if (msg.replay && msg.replay.run !== status.replay?.run) jumped(msg.replay);
    status = msg;
  } else if (msg.type === "results") {
    if (msg.recording && status.recording && msg.recording !== status.recording) return; // from a previous source
    if (msg.replay && status.replay && msg.replay.run !== status.replay.run) return; // from before a jump
    lastMessageAt = performance.now();
    if (afterJump.results) { // what was kept belongs to another moment of the recording
      afterJump.results = false;
      latest = lastNumeral = null;
    }
    results = msg;
    if (msg.status === "ok") {
      latest = msg;
      receivedAt = performance.now();
    } else if (msg.status === "warming_up") latest = null; // a new session, or the face came back: no traces yet
  } else if (msg.type === "map") {
    if (msg.recording && status.recording && msg.recording !== status.recording) return;
    if (afterJump.map) { // no map at this moment: the one of the moment before is not "the last" one
      afterJump.map = false;
      if (msg.status === "paused" || msg.status === "error") scene.ctx = EMPTY;
    }
    if (msg.status === "paused" || msg.status === "error") mapPaused = scene.ctx !== EMPTY;
    else {
      mapPaused = false;
      scene.ctx = mapContext(msg);
      if (Array.isArray(msg.landmarks)) {
        lastLandmarks = msg.landmarks;
        face?.setShape(msg.landmarks);
        before.face?.setShape(msg.landmarks); // "before" is the same person: the same shape
      }
    }
  } else if (msg.type === "baselines") return onBaselines(msg);
  else if (msg.type === "error") {
    if (asked) baselineSays(`${asked === "save" ? "Not saved" : "Not changed"}: ${msg.message}`);
    asked = null;
    return;
  } else return;
  liveScene();
  render();
  renderSheet();
}

function connect() {
  const ws = new WebSocket(`wss://${location.host}/ws/viewer`);
  socket = ws;
  ws.onopen = renderSheet; // (nothing is sent on connecting: the method stays as the server has it)
  ws.onmessage = (ev) => {
    let msg;
    try {
      msg = JSON.parse(ev.data);
    } catch {
      return; // unreadable: the silence watch below will say so if it lasts
    }
    onMessage(msg);
  };
  ws.onclose = () => {
    onMessage({ ...status, type: "status", phone: "server unreachable", replay: undefined });
    setTimeout(connect, 1000);
  };
}

function startLive() {
  traces = (now) => {
    if (!latest?.series) return { waves: [] };
    // Seconds of session time since the data arrived (a 4x replay moves 4x faster).
    const speed = latest.replay?.speed ?? 1;
    const age = Math.min((now - receivedAt) / 1000, 1.0) * speed;
    events = events.filter((e) => ((now - e.at) / 1000) * speed <= recorder.seconds); // off the strip's left edge: gone
    return { waves: LANES.map(([id]) => latest.series[id]?.wave ?? null), fs: latest.fs, age, old: bandFrozenAt != null,
      events: events.map((e) => ({ age: ((now - e.at) / 1000) * speed, text: e.text })) };
  };
  liveScene();
  render();
  connect();
  // Once a second: has the server gone quiet? (Also lets the numeral take its once-a-second step.)
  setInterval(() => { liveScene(); render(); }, 1000);
}

$("pair").addEventListener("click", () => setPair(!show.pair));
if (DEMO) await startDemo();
else startLive();
if (params.get("pair") === "1") await setPair(true);
if (params.get("setup") === "1") openSheet(true); // ?setup=1: the page opens with the Setup sheet showing
requestAnimationFrame(frame);
document.documentElement.dataset.ready = "1"; // for the screenshot script
