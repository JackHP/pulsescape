// The walking page (walk.html): the panel, the trace and Setup.
//
// main.js measures, as on the working page; this file only DRAWS what main.js already knows
// (window.pulsescapePhone.snapshot()), four times a second, and the pulse trace more often:
//
//   three flag windows  pc, face, data: empty while all is well (web/ui/flags.js)
//   the note            one or two short sentences: what a flag means, or an error
//   the heart rate      large, thin digits, as in the before / after clip. How sure it is shows
//                       in how they are drawn (web/ui/numeral.js formOf): hatched blocks while
//                       collecting, an outline for a best guess, grey when likely, solid when clear
//   HOW SURE            the four states as a level, filled up to the current one (createLadder)
//   the trace           the pulse in the skin's colour over the last few seconds: the wave the
//                       10-second reading is taken from (the phone's own maths, web/engine/)
//   Setup               front or rear camera, the shot, what is drawn on the picture: it presses
//                       main.js's own controls, so nothing here measures or sends anything. The
//                       picture behind it is blurred while it is open (on screen only)
//   far, on a tripod    the face enlarged in a window (with its width in pixels and the distance
//                       you typed), a dimension line under the face itself, the zoom along the
//                       bottom of the picture
//
// The rules (which state, which flag, which words) are web/ui/reading.js, shared with the PC's
// screen and the other phone page, and tested in node. Nothing here pulses with the heartbeat
// except the thin line of the trace: at arm's length this screen lights the face it measures.

import { createFlags } from "/ui/flags.js";
import { createLadder, formOf } from "/ui/numeral.js";
import { clock, clockText, noteFrom, numeralFromEstimate, phoneFlagsFrom } from "/ui/reading.js";

const $ = (id) => document.getElementById(id);
const EVERY_MS = 250;
const finite = (v) => typeof v === "number" && Number.isFinite(v);
const phone = () => window.pulsescapePhone ?? null;

// ---- one fixed drawing, scaled to the phone's width -------------------------------------------

function fit() {
  // The plate and the panel are drawings 390 wide; on a wider or narrower phone they are scaled as a whole.
  document.documentElement.style.setProperty("--s", String(Math.min(innerWidth, 520) / 390));
}
addEventListener("resize", fit);
fit();

const flags = createFlags($("flags"), ["pc", "face", "data"]);
const ladder = createLadder($("ladder"));

// ---- the keys ----------------------------------------------------------------------------------

function openSheet(open) {
  $("sheet").hidden = !open;
  $("setup-key").setAttribute("aria-expanded", String(open));
  document.body.classList.toggle("setup-open", open); // the picture behind it blurs
}
$("setup-key").addEventListener("click", () => openSheet($("sheet").hidden));
$("sheet-done").addEventListener("click", () => openSheet(false));
// Stop ends the session: the page starts afresh (what is kept on the phone is written first,
// main.js does that when the page is left). A new Start is a new session and a new recording.
$("stop").addEventListener("click", () => location.reload());
$("builder-key").addEventListener("click", () => {
  const on = $("builder").hidden;
  $("builder").hidden = !on;
  $("builder-key").setAttribute("aria-pressed", String(on));
});

/** A bank of keys of which one is in force: filled bright (tokens.css .choices button.on). */
function press(key, on) {
  key.classList.toggle("on", on);
  key.setAttribute("aria-pressed", String(on));
}

// Front or rear. Before Start it says which camera Start opens; while running it switches
// camera through main.js's own list (the measurement then starts settling afresh).
function chooseFacing(facing) {
  const s = phone()?.snapshot?.();
  if (!s?.started) {
    showFacing(phone()?.choose?.({ facing }) ?? facing);
    return;
  }
  const select = $("camera-select");
  if (s.facing === facing || select.disabled) return; // already, or a switch is under way
  select.value = `facing:${facing}`;
  select.dispatchEvent(new Event("change"));
}
function showFacing(facing) {
  press($("face-front"), facing === "user");
  press($("face-rear"), facing === "environment");
}
$("face-front").addEventListener("click", () => chooseFacing("user"));
$("face-rear").addEventListener("click", () => chooseFacing("environment"));

// What is drawn on the picture: main.js has two switches (the face's points and the patches'
// outlines; the pulse view). The three keys press them; what is in force is read back from them.
const VIEW_WORDS = {
  mesh: "Points and patches: where the face is followed, and the patches of skin measured.",
  pulse: "Pulse: each heartbeat's flush on the face, made visible.",
  none: "Nothing: the camera's picture only.",
};
const dotsOn = () => $("toggle-dots").textContent === "Hide overlay";
const pulseOn = () => $("toggle-pulse").textContent === "Hide pulse";
const viewNow = () => (pulseOn() ? "pulse" : dotsOn() ? "mesh" : "none");
function setView(view) {
  if (view === viewNow()) return;
  if (view === "pulse") {
    $("toggle-pulse").click();
    return;
  }
  if (pulseOn()) $("toggle-pulse").click();
  if (dotsOn() !== (view === "mesh")) $("toggle-dots").click();
}
for (const view of ["mesh", "pulse", "none"]) $(`view-${view}`).addEventListener("click", () => setView(view));
function showViews(started) {
  const now = viewNow();
  for (const view of ["mesh", "pulse", "none"]) {
    press($(`view-${view}`), view === now);
    $(`view-${view}`).disabled = view === "pulse" ? $("toggle-pulse").disabled : $("toggle-dots").disabled;
  }
  $("views-said").textContent = VIEW_WORDS[now] + (started ? "" : " Chosen once the camera runs.");
}

// ---- the shot: at arm's length, or far on a tripod -------------------------------------------
//
// Far away (a telephoto lens, a tripod, 100 m and more) the face is a few dozen pixels wide. Its
// points and patches would cover it, so they go off; instead the face is shown enlarged in a
// window (the loupe) that also says how wide the face is in the picture's pixels and how far away
// (the distance you typed), a dimension line under the face marks which face it is, and the zoom
// sits along the bottom of the picture. Chosen by itself when the lens is a telephoto one ("Back
// Telephoto Camera" on an iPhone); the keys in Setup overrule that until another lens is chosen.

const TELEPHOTO = /tele/i;
const SHOT_WORDS = {
  near: "At arm's length: the face's points and patches on the picture.",
  far: "Far: the face enlarged in a window, with its width in pixels and your distance; the zoom on the picture. Chosen by itself with a telephoto lens.",
};
let far = false; // the shot in force
let farChosen = null; // what was pressed in Setup: true / false, or null = follow the lens
let lensSeen = null; // the lens last seen (a different one follows its own kind again)
let viewWanted = null; // a view to switch to once main.js lets it (the camera runs)

function farFrom(s) {
  const lens = s?.lens ?? null;
  if (lens && lensSeen && lens !== lensSeen) farChosen = null;
  if (lens) lensSeen = lens;
  return farChosen ?? TELEPHOTO.test(lens ?? "");
}
function showShot(on) {
  press($("shot-near"), !on);
  press($("shot-far"), on);
  $("shot-said").textContent = SHOT_WORDS[on ? "far" : "near"];
  if (on === far) return;
  far = on;
  document.body.classList.toggle("far", on);
  viewWanted = on ? "none" : "mesh"; // (a view chosen by hand afterwards stays)
  loupe.view = null;
}
$("shot-near").addEventListener("click", () => ((farChosen = false), showShot(false)));
$("shot-far").addEventListener("click", () => ((farChosen = true), showShot(true)));

let distance = null; // metres, typed by you (the phone does not measure distance)
$("distance").addEventListener("input", () => {
  const v = Number($("distance").value);
  distance = $("distance").value !== "" && v > 0 && v <= 2000 ? v : null;
  showLoupeFacts(phone()?.snapshot?.() ?? null);
});
// The key in the loupe, there until a distance has been typed: Setup opens at the distance's line.
$("loupe-distance").addEventListener("click", () => {
  openSheet(true);
  $("distance").scrollIntoView({ block: "center" });
  $("distance").focus();
});

/** Far: a dimension line UNDER the face (nothing is drawn on the person) and its width in pixels: which face the loupe shows. */
function drawMarks(s) {
  const stage = $("stage");
  const marks = $("marks");
  const W = stage.clientWidth;
  const H = stage.clientHeight;
  if (!far || !W || !H || !s?.started || !s.box) return marks.replaceChildren();
  marks.setAttribute("viewBox", `0 0 ${W} ${H}`);
  // The front camera's picture is shown as in a mirror; the marks follow it, their words do not.
  const mirrored = !stage.classList.contains("unmirrored");
  const X = (fraction) => (mirrored ? 1 - fraction : fraction) * W;
  const left = Math.round(Math.min(X(s.box.left), X(s.box.right))) + 0.5;
  const right = Math.round(Math.max(X(s.box.left), X(s.box.right))) + 0.5;
  // Kept inside the part of the picture that is on screen, above the zoom bar.
  const seen = $("picture").getBoundingClientRect().bottom - stage.getBoundingClientRect().top;
  const y = Math.round(Math.min(s.box.bottom * H + 14, Math.min(H, seen) - 104)) + 0.5;
  const mid = (left + right) / 2;
  let svg = `<path class="line" d="M${left} ${y - 6} v12 M${right} ${y - 6} v12 M${left} ${y} H${right}"/>`;
  if (Number.isFinite(s.aim?.faceWidth)) svg += `<text x="${mid}" y="${y + 22}" text-anchor="middle">${Math.round(s.aim.faceWidth)} px</text>`;
  marks.innerHTML = svg; // (numbers only: nothing from outside this page)
}

// The zoom along the bottom of the picture (far only, when the camera has one). The camera is told
// when the finger lifts, as by the zoom in Setup; meanwhile only the number moves.
const zoomInput = $("zoom");
let zoomDragging = false;
zoomInput.addEventListener("input", () => {
  zoomDragging = true;
  $("zoom-value").textContent = Number(zoomInput.value).toFixed(1);
});
zoomInput.addEventListener("change", () => {
  zoomDragging = false;
  phone()?.setZoom?.(Number(zoomInput.value));
});
function showZoom(s) {
  const z = far && s?.started ? s.zoom : null;
  $("zoombar").hidden = !z;
  if (!z || zoomDragging) return;
  for (const key of ["min", "max", "step"]) if (zoomInput[key] !== String(z[key])) zoomInput[key] = String(z[key]);
  zoomInput.value = String(z.value);
  $("zoom-value").textContent = Number(z.value).toFixed(1);
}

// The loupe: the square around the face, cut from the camera's own copy of the frame (the one
// that is measured) and drawn large. Only drawn: nothing here changes what is measured. The
// square follows the face smoothly, so a box that wobbles by a pixel does not shake the window,
// and stays for a moment when the face is lost for an instant.
const loupe = { canvas: $("loupe").querySelector("canvas"), box: null, boxAt: 0, view: null, drawn: false };
const LOUPE_KEEP_MS = 1500;

function followLoupe(s) {
  if (s?.box) [loupe.box, loupe.boxAt] = [s.box, performance.now()];
  else if (performance.now() - loupe.boxAt > LOUPE_KEEP_MS) loupe.box = null;
  placeLoupe(s);
  showLoupeFacts(s);
}

/**
 * The loupe sits at the top of the picture, on the side the face is NOT on, so it never covers
 * the face or the line under it. It changes sides only when the face is clearly in the other
 * half (past 58% of the way across), so a face near the middle does not make it jump about.
 */
function placeLoupe(s) {
  if (!far || !s?.box) return;
  const stage = $("stage").getBoundingClientRect();
  const picture = $("picture").getBoundingClientRect();
  if (!stage.width || !picture.width) return;
  let across = (s.box.left + s.box.right) / 2; // of the camera's picture
  if (!$("stage").classList.contains("unmirrored")) across = 1 - across; // as shown: a mirror for the front camera
  const onScreen = (stage.left + across * stage.width - picture.left) / picture.width; // of the part that is on screen
  const el = $("loupe");
  if (onScreen > 0.58) el.classList.add("left");
  else if (onScreen < 0.42) el.classList.remove("left");
}

/** Under the enlarged face: how wide it is in the camera's picture, and the distance you typed (or the key that asks for it). */
function showLoupeFacts(s) {
  const width = s?.started && s.box ? s.aim?.faceWidth : NaN;
  $("loupe-px").textContent = finite(width) ? `${Math.round(width)} px wide` : "no face now";
  $("loupe-m").textContent = distance !== null ? `${Number(distance.toFixed(1))} m, entered` : "";
  $("loupe-distance").hidden = distance !== null;
}

function drawLoupe() {
  const c = loupe.canvas;
  const g = c.getContext("2d");
  const frame = $("frame");
  const b = loupe.box;
  const fw = frame.width;
  const fh = frame.height;
  if (!b || !fw || !fh) {
    if (loupe.drawn) g.clearRect(0, 0, c.width, c.height); // the hatch behind it shows: no face
    loupe.drawn = false;
    loupe.view = null;
    return;
  }
  const want = {
    cx: ((b.left + b.right) / 2) * fw,
    cy: ((b.top + b.bottom) / 2) * fh,
    side: Math.min(fw, fh, Math.max(24, 1.25 * Math.max((b.right - b.left) * fw, (b.bottom - b.top) * fh))),
  };
  const v = (loupe.view ??= want);
  for (const key of ["cx", "cy", "side"]) v[key] += (want[key] - v[key]) * 0.2;
  const sx = Math.max(0, Math.min(fw - v.side, v.cx - v.side / 2));
  const sy = Math.max(0, Math.min(fh - v.side, v.cy - v.side / 2));
  g.save();
  if (!$("stage").classList.contains("unmirrored")) g.setTransform(-1, 0, 0, 1, c.width, 0); // as the picture: a mirror for the front camera
  g.imageSmoothingEnabled = true;
  g.imageSmoothingQuality = "high";
  g.drawImage(frame, sx, sy, v.side, v.side, 0, 0, c.width, c.height);
  g.restore();
  loupe.drawn = true;
}

// ---- the heart rate --------------------------------------------------------------------------

function drawRate(n, old) {
  // The followed rate when there is one, else the 10 s reading's own (a source the rate cannot
  // be followed on; reading.js then never calls it more than "likely").
  const value = finite(n.bpm) ? n.bpm : finite(n.reading) ? n.reading : null;
  const bpm = $("bpm");
  if (n.has && value !== null) {
    bpm.textContent = String(Math.round(value));
    bpm.dataset.form = formOf(n.state);
  } else {
    bpm.innerHTML = "<i></i><i></i>"; // no number yet: never a made-up one
    bpm.dataset.form = "hatched";
  }
  $("rate").classList.toggle("is-old", !!old);
  $("ladder").classList.toggle("is-old", !!old);
  const c = n.collected;
  $("count").textContent = !n.has && c && finite(c.seconds) && finite(c.needed) ? `${Math.floor(c.seconds)} of ${Math.round(c.needed)} s` : "";
  $("rate").setAttribute("aria-label", n.has && value !== null
    ? `Estimated heart rate ${Math.round(value)} beats a minute, ${n.state}${old ? ", last reading, not live" : ""}`
    : "Estimated heart rate: no number yet");
}

// ---- the trace: the pulse in the skin's colour -------------------------------------------------
//
// About once a second the phone's own maths hands over the whole face's pulse over the last
// 10 s (the band-passed colour change the heart rate is read from). The window shows SPAN_MS of
// it, ending BEHIND_MS before now, and slides along smoothly in between: each new wave covers
// the stretch the old one was showing, so the line goes on without a jump. A wave's newest
// sample is taken to be from the moment it arrived (the frames' own times may be on another
// clock than the page's). When the reading stops being live (no face, no estimate) the line
// stops where it was and dims, like the number.

const SPAN_MS = 6000;
const BEHIND_MS = 1300;
// dirty: something changed that a moving line would not show by itself (it stopped, or went)
const trace = { canvas: $("trace").querySelector("canvas"), wave: null, seenAt: null, live: false, frozenAt: null, scale: 0, dirty: false };
const ink = { figure: "#f3f0e8", old: "#6f6d68" };
{
  const css = getComputedStyle(document.documentElement);
  ink.figure = css.getPropertyValue("--figure").trim() || ink.figure;
  ink.old = css.getPropertyValue("--old").trim() || ink.old;
}

function followTrace(s, live) {
  const now = performance.now();
  if (live && s.wave?.values?.length && s.waveAt !== trace.seenAt) {
    trace.wave = { values: s.wave.values, fs: s.wave.fs, endAt: s.waveAt };
    trace.seenAt = s.waveAt;
  }
  if (live && trace.wave) trace.frozenAt = null;
  else if (trace.live) Object.assign(trace, { frozenAt: now, dirty: true }); // it stops here, and dims
  trace.live = live && !!trace.wave;
  if (!s?.started && trace.wave) Object.assign(trace, { wave: null, seenAt: null, live: false, frozenAt: null, scale: 0, dirty: true });
}

function drawTrace(now) {
  const c = trace.canvas;
  const box = c.getBoundingClientRect();
  const W = Math.round(box.width * devicePixelRatio);
  const H = Math.round(box.height * devicePixelRatio);
  if (!W || !H) return;
  if (c.width !== W || c.height !== H) [c.width, c.height] = [W, H];
  const g = c.getContext("2d");
  g.clearRect(0, 0, W, H);
  const w = trace.wave;
  if (!w) return;
  const right = (trace.frozenAt ?? now) - BEHIND_MS;
  const left = right - SPAN_MS;
  const k = W / 358; // the window is 358 wide in the drawing
  const [x0, x1, top, bottom] = [12 * k, 346 * k, 25 * k, 56 * k]; // the line's box, under the label
  const mid = (top + bottom) / 2;
  const half = (bottom - top) / 2;
  const n = w.values.length;
  const step = 1000 / w.fs;
  const at = (i) => w.endAt - (n - 1 - i) * step; // when sample i was taken (page clock)
  const first = Math.max(0, Math.ceil(n - 1 - (w.endAt - left) / step));
  const last = Math.min(n - 1, Math.floor(n - 1 - (w.endAt - right) / step));
  if (last - first < 2) return;
  let peak = 0;
  for (let i = first; i <= last; i++) peak = Math.max(peak, Math.abs(w.values[i]));
  // The height follows the wave's size: it grows at once and shrinks slowly, so one quiet
  // second does not blow the noise up to full height.
  trace.scale = peak >= trace.scale ? peak : Math.max(peak, trace.scale * 0.995);
  const gain = trace.scale > 0 ? half / (trace.scale * 1.08) : 0;
  const X = (t) => x0 + ((t - left) / SPAN_MS) * (x1 - x0);
  const Y = (v) => mid - v * gain;
  g.beginPath();
  for (let i = first; i <= last; i++) (i === first ? g.moveTo : g.lineTo).call(g, X(at(i)), Y(w.values[i]));
  const colour = trace.live ? ink.figure : ink.old;
  g.strokeStyle = colour;
  g.lineWidth = 1.6 * k;
  g.lineJoin = g.lineCap = "round";
  g.stroke();
  // the newest point drawn: a small dot, as in the clip
  g.fillStyle = colour;
  g.beginPath();
  g.arc(X(at(last)), Y(w.values[last]), 3 * k, 0, 2 * Math.PI);
  g.fill();
}

let drawnAt = 0;
function animate(now) {
  requestAnimationFrame(animate);
  // About 30 times a second; nothing while the page is hidden. The trace while it moves, and once
  // more when it stops or goes; the loupe while the shot is far and the camera runs.
  if (document.hidden || now - drawnAt < 32) return;
  drawnAt = now;
  if (trace.live || trace.dirty) {
    trace.dirty = false;
    drawTrace(now);
  }
  if (far && !document.body.classList.contains("idle")) drawLoupe();
}
requestAnimationFrame(animate);

// ---- when Start failed ------------------------------------------------------------------------

let troubleShown = null;
/** In the picture's place: what went wrong and what to do about it (startproblem.js), until Start is tapped again. */
function showTrouble(problem) {
  if (problem === troubleShown) return;
  troubleShown = problem;
  $("about").hidden = !!problem;
  $("trouble").hidden = !problem;
  $("trouble").querySelector("h1").textContent = problem?.title ?? "";
  $("trouble").querySelector("ol").replaceChildren(...(problem?.steps ?? []).map((step) => {
    const li = document.createElement("li");
    li.textContent = step;
    return li;
  }));
}

// ---- four times a second ---------------------------------------------------------------------

let lastNumeral = null; // the last reading that had a rate: kept, dimmed, when the rate goes away
let lastNumeralAt = ""; // ...and the clock time it was shown at
let numeralAt = 0; // the number changes at most once a second
let shown = null;

function tick() {
  const s = phone()?.snapshot?.() ?? null;
  const started = !!s?.started;
  document.body.classList.toggle("idle", !started);
  $("stop").hidden = !started; // (main.js hides START itself once the camera runs)
  $("lens-later").hidden = started;
  showTrouble(started ? null : s?.problem ?? null);
  showFacing(s?.facing ?? "user");
  showShot(farFrom(s));
  if (viewWanted && !$("toggle-dots").disabled) {
    setView(viewWanted);
    viewWanted = null;
  }
  showViews(started);
  showZoom(s);
  followLoupe(s);
  drawMarks(s);
  for (const key of [$("face-front"), $("face-rear")]) key.disabled = started && $("camera-select").disabled;
  $("running-time").textContent = clock(started ? s.runningS : 0);

  const message = $("message");
  const error = message.classList.contains("bad") ? message.textContent : "";
  let note = "";
  let live = false;
  if (!s) {
    note = "The page did not load fully. Reload it.";
  } else if (!started) {
    lastNumeral = null;
    note = message.textContent; // what Start is doing, or why it could not
  } else {
    const fresh = s.ageS <= 3 ? s.estimate : null;
    const f = phoneFlagsFrom({ started, link: s.link, estimate: s.estimate, ageS: s.ageS, aim: s.aim, turn: s.turn, searching: !!s.search, runningS: s.runningS });
    if (s.search?.pointed && f.face === "SEARCHING") {
      f.note = s.search.widened ? "Nothing where you tapped. Looking everywhere as well." : "Looking only where you tapped. Change it under Setup.";
    }
    const n = numeralFromEstimate(fresh);
    if (n.has) {
      lastNumeral = n;
      lastNumeralAt = clockText(new Date());
    }
    // No rate right now: the last one stays, dimmed, and a flag says why.
    const keep = ((!n.has && n.state !== "collecting") || f.old) && !!lastNumeral;
    const next = keep ? { ...lastNumeral, old: true } : { ...n, old: false };
    const now = performance.now();
    if (!shown || now - numeralAt >= 1000 || next.state !== shown.state || next.old !== shown.old) {
      shown = next;
      numeralAt = now;
      drawRate(shown, shown.old);
      ladder.set(shown.old ? lastNumeral.state : n.state);
    }
    for (const name of ["pc", "face", "data"]) flags.set(name, f[name]);
    note = error || noteFrom(f, keep ? null : n, keep, lastNumeralAt);
    live = !!fresh && !f.old && fresh.status === "ok" && fresh.problem !== "face_lost";
  }
  if (!started) {
    for (const name of ["pc", "face", "data"]) flags.set(name, null);
    shown = null;
    drawRate({ has: false, state: null }, false);
    ladder.set(null);
  }
  followTrace(s ?? {}, live);
  $("note").querySelector(".value").textContent = error || note;
  $("note").classList.toggle("bad", !!error);
}

tick();
setInterval(tick, EVERY_MS);
document.documentElement.dataset.ready = "1"; // for the screenshot script
