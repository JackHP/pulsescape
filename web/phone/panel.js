// The phone page in the new look (next.html): its panel and the marks on the picture.
//
// main.js measures, as on the working page; this file only DRAWS what main.js already
// knows (window.pulsescapePhone.snapshot()), four times a second:
//
//   the split numeral   the rate followed over the last minute (upper half) and the newest
//                       10-second reading (lower half): web/ui/numeral.js
//   three flag windows  pc, face, data: empty while all is well (web/ui/flags.js)
//   the note            one or two short sentences: what a flag means, or an error
//   the wander window   the face's travel over the last second inside the square a steady
//                       face stays in (aim.js)
//   on the picture      a dimension line UNDER the face (its width in the camera's pixels,
//                       and the distance if you typed one), or a thin frame where a far
//                       face is being looked for. Nothing is drawn on the person.
//
// Why only four times a second, and nothing that pulses: at arm's length this screen lights
// the face being measured. The rules (which state, which flag) are web/ui/reading.js, shared
// with the PC's screen and tested in node.

import { createFlags } from "/ui/flags.js";
import { createLadder, createNumeral } from "/ui/numeral.js";
import { clockText, noteFrom, numeralFromEstimate, phoneFlagsFrom } from "/ui/reading.js";
import { WANDER_HALF } from "./aim.js";

const $ = (id) => document.getElementById(id);
const EVERY_MS = 250;

// ---- one fixed panel, scaled to the phone's width --------------------------------------------

function fit() {
  // The panel is a drawing 390 wide; on a wider or narrower phone it is scaled as a whole.
  document.documentElement.style.setProperty("--s", String(Math.min(innerWidth, 520) / 390));
}
addEventListener("resize", fit);
fit();

const flags = createFlags($("flags"), ["pc", "face", "data"]);
const numeral = createNumeral($("numeral"), { scale: 0.42 });
const ladder = createLadder($("ladder"));

// ---- the keys ----------------------------------------------------------------------------------

function openSheet(open) {
  $("sheet").hidden = !open;
  $("camera-key").setAttribute("aria-expanded", String(open));
}
$("camera-key").addEventListener("click", () => openSheet($("sheet").hidden));
$("sheet-done").addEventListener("click", () => openSheet(false));
// Stop ends the session: the page starts afresh (what is kept on the phone is written first,
// main.js does that when the page is left). A new Start is a new session and a new recording.
$("stop").addEventListener("click", () => location.reload());
$("builder-key").addEventListener("click", () => {
  const on = $("builder").hidden;
  $("builder").hidden = !on;
  $("builder-key").setAttribute("aria-pressed", String(on));
});

// ---- the marks on the picture ----------------------------------------------------------------

let distance = null; // metres, typed by the user (the phone does not measure distance)
$("distance").addEventListener("input", () => {
  const v = Number($("distance").value);
  distance = $("distance").value !== "" && v > 0 && v <= 2000 ? v : null;
});

function drawMarks(s) {
  const stage = $("stage");
  const W = stage.clientWidth;
  const H = stage.clientHeight;
  const marks = $("marks");
  if (!W || !H || !s?.started) return marks.replaceChildren();
  marks.setAttribute("viewBox", `0 0 ${W} ${H}`);
  // The front camera's picture is shown as in a mirror; the marks follow it, their words do not.
  const mirrored = !stage.classList.contains("unmirrored");
  const X = (fraction) => (mirrored ? 1 - fraction : fraction) * W;
  let svg = "";
  if (s.box) {
    // A face: only a dimension line under it, as on a drawing.
    const left = Math.round(Math.min(X(s.box.left), X(s.box.right))) + 0.5;
    const right = Math.round(Math.max(X(s.box.left), X(s.box.right))) + 0.5;
    const y = Math.round(Math.min(s.box.bottom * H + 16, H - 44)) + 0.5; // (kept inside the picture)
    const mid = (left + right) / 2;
    svg += `<path class="line" d="M${left} ${y - 6} v12 M${right} ${y - 6} v12 M${left} ${y} H${right}"/>`;
    if (Number.isFinite(s.aim?.faceWidth)) svg += `<text x="${mid}" y="${y + 22}" text-anchor="middle">${Math.round(s.aim.faceWidth)} px</text>`;
    if (distance !== null) svg += `<text x="${mid}" y="${y + 40}" text-anchor="middle">${Number(distance.toFixed(1))} m, entered</text>`;
  } else if (s.search) {
    // No face: a thin frame where the search is looking right now. It steps across the picture.
    const [pw, ph] = s.search.picture;
    const win = s.search.window;
    if (pw > 0 && ph > 0) {
      const k = W / pw;
      const side = win ? win.side * k : null;
      const x = win ? (mirrored ? W - (win.x + win.side) * k : win.x * k) : 0;
      const [fx, fy, fw, fh] = win ? [x, win.y * k, side, side] : [0, 0, W, H];
      svg += `<rect class="frame" x="${Math.round(fx) + 1.5}" y="${Math.round(fy) + 1.5}" width="${Math.max(0, Math.round(fw) - 3)}" height="${Math.max(0, Math.round(fh) - 3)}"/>`;
    }
  }
  marks.innerHTML = svg; // (numbers only: nothing from outside this page)
}

// ---- the wander window ---------------------------------------------------------------------

function drawWander(s) {
  const mirrored = !$("stage").classList.contains("unmirrored");
  // The square drawn is the steady limit (aim.js WANDER_HALF); the window around it leaves a margin.
  let svg = `<rect x="6.5" y="6.5" width="31" height="31"/>`;
  const points = s?.started ? s.wander ?? [] : [];
  if (points.length > 1) {
    const at = (v) => Math.max(1, Math.min(43, 22 + (v / WANDER_HALF) * 15.5)).toFixed(1);
    svg += `<path d="${points.map(([dx, dy], i) => `${i ? "L" : "M"}${at(mirrored ? -dx : dx)} ${at(dy)}`).join(" ")}"/>`;
  }
  $("wander").innerHTML = svg;
  const word = { steady: "Steady", moving: "Moving", shaky: "Shaky" }[s?.started ? s.aim?.verdict : ""] ?? "";
  $("steady-word").textContent = word;
}

// ---- four times a second ---------------------------------------------------------------------

let lastNumeral = null; // the last reading that had a rate: kept, dimmed, when the rate goes away
let lastNumeralAt = ""; // ...and the clock time it was shown at
let numeralAt = 0; // the numeral moves at most once a second
let shown = null;

function tick() {
  const s = window.pulsescapePhone?.snapshot?.() ?? null;
  const started = !!s?.started;
  document.body.classList.toggle("idle", !started);
  $("stop").hidden = !started; // (main.js hides START itself once the camera runs)

  const message = $("message");
  const error = message.classList.contains("bad") ? message.textContent : "";
  let note = "";
  if (!s) {
    note = "The page did not load fully. Reload it.";
  } else if (!started) {
    lastNumeral = null;
    note = message.textContent; // what Start is doing, or why it could not
  } else {
    const fresh = s.ageS <= 3 ? s.estimate : null;
    const f = phoneFlagsFrom({ started, link: s.link, estimate: s.estimate, ageS: s.ageS, aim: s.aim, turn: s.turn, searching: !!s.search, runningS: s.runningS });
    if (s.search?.pointed && f.face === "SEARCHING") {
      f.note = s.search.widened ? "Nothing where you tapped. Looking everywhere as well." : "Looking only where you tapped. Change it under Camera.";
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
      numeral.set(shown);
      ladder.set(shown.old ? lastNumeral.state : n.state);
    }
    for (const name of ["pc", "face", "data"]) flags.set(name, f[name]);
    note = error || noteFrom(f, keep ? null : n, keep, lastNumeralAt);
  }
  if (!started) {
    for (const name of ["pc", "face", "data"]) flags.set(name, null);
    shown = null;
  }
  $("note").querySelector(".value").textContent = error || note;
  $("note").classList.toggle("bad", !!error);
  drawMarks(s);
  drawWander(s);
}

numeral.set({ state: "collecting", bpm: null, reading: null, collected: null, old: false });
ladder.set("collecting");
tick();
setInterval(tick, EVERY_MS);
document.documentElement.dataset.ready = "1"; // for the screenshot script
