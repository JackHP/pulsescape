// Preview of the new phone look, as a still.
//
// EXAMPLES ONLY: no camera is opened and nothing is measured. The picture is a
// drawn stand-in (a blurred shape where a person would be), and the numbers
// are made up so each state can be looked at.

import { createFlags } from "/ui/flags.js";
import { STATES, createLadder, createNumeral } from "/ui/numeral.js";

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);

function fit() {
  const s = Math.min(innerWidth / 390, innerHeight / 844);
  $("stage").style.transform = `translate(${(innerWidth - 390 * s) / 2}px, ${(innerHeight - 844 * s) / 2}px) scale(${s})`;
}
addEventListener("resize", fit);
fit();

const show = {
  state: STATES.includes(params.get("state")) ? params.get("state") : "clear",
  flag: params.get("flag") === "1", // the PC cannot be reached
  search: params.get("search") === "1", // still looking for a far, small face
  start: params.get("start") === "1", // before Start was pressed
};
const BPM = 72;
const READING_APART = { collecting: null, "best guess": -6, likely: 2, clear: 0 };
// Where the stand-in's head is in the picture (390 x 564): see .head in phone.html.
const FACE = { left: 133, right: 257, chin: 292 };
const FACE_PX = 64; // what the camera would report: the face's width in its own pixels
const DISTANCE_M = 85; // typed in by the user: the phone does not measure distance

const flags = createFlags($("flags"), ["pc", "face", "data"]);
const numeral = createNumeral($("numeral"), { scale: 0.42 });
const ladder = createLadder($("ladder"));

/** The marks on the picture. None of them sits on the person. */
function renderMarks() {
  let s = "";
  if (show.start) return ($("marks").innerHTML = "");
  if (show.search) {
    // Looking for a far face: thin frames step across the picture, one at a time.
    const size = 98;
    for (let r = 0; r < 4; r++) for (let c = 0; c < 3; c++) {
      s += `<rect class="frame${r === 0 && c === 2 ? " on" : ""}" x="${24 + c * (size + 24) + 0.5}" y="${40 + r * (size + 24) + 0.5}" width="${size}" height="${size}"/>`;
    }
  } else {
    // Found: only a dimension line UNDER the face, as on a drawing: how wide the
    // face is in the camera's pixels, and the distance if the user typed one in.
    const y = FACE.chin + 26.5;
    s += `<path d="M${FACE.left + 0.5} ${y - 6} v12 M${FACE.right + 0.5} ${y - 6} v12 M${FACE.left} ${y} H${FACE.right}" stroke="#f3f0e8" fill="none"/>
      <text class="dim" x="${(FACE.left + FACE.right) / 2}" y="${y + 20}" text-anchor="middle">${FACE_PX} px</text>
      <text class="dim" x="${(FACE.left + FACE.right) / 2}" y="${y + 37}" text-anchor="middle">${DISTANCE_M} m, entered</text>`;
  }
  $("marks").innerHTML = s;
}

function render() {
  $("stage").classList.toggle("start", show.start);
  $("go").textContent = show.start ? "Start" : "Stop";
  const state = show.search ? "collecting" : show.state;
  const live = state !== "collecting";
  const apart = READING_APART[state];
  numeral.set({ state, bpm: live ? BPM : null, reading: apart == null ? null : BPM + apart, old: show.flag && false,
    collected: show.search ? null : { seconds: 8, needed: 20 } });
  ladder.set(state);
  flags.set("pc", show.flag ? "NO PC" : null);
  flags.set("face", show.search && !show.start ? "SEARCHING" : null);
  renderMarks();
}

$("go").addEventListener("click", () => { show.start = !show.start; render(); });
addEventListener("keydown", (ev) => {
  if (ev.ctrlKey || ev.metaKey || ev.altKey) return;
  const k = ev.key.toLowerCase();
  if ("1234".includes(k) && k) show.state = STATES[Number(k) - 1];
  else if (k === "f") show.flag = !show.flag;
  else if (k === "s") show.search = !show.search;
  else return;
  render();
});

render();
await document.fonts.ready;
document.documentElement.dataset.ready = "1"; // for the screenshot script
