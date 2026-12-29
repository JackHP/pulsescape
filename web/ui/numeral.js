// The split numeral: the heart rate drawn as two halves of one number.
//
// The server (and the phone's own maths) already work out the heart rate in
// two independent ways:
//   - the rate FOLLOWED over the last minute or so (a tracker that carries the
//     rhythm along from second to second), and
//   - the newest 10-SECOND READING (the tallest rhythm in just the last 10 s).
// "Clear" has always meant: the two agree, and the 10 s reading stands out of
// the noise. An old optical rangefinder shows two images of one thing and you
// turn a wheel until they coincide. Here the two readings are the two images:
//
//   upper half   the followed rate
//   lower half   the same digits, shifted sideways by how far the 10 s
//                reading is from it; hatched while there is no 10 s reading
//
// and how sure the whole thing is shows in how the digits are drawn:
//   collecting   hatched, no number yet
//   best guess   outline only
//   likely       grey
//   clear        solid, the halves fused
//
// So the picture cannot look surer than the reading is: a number that is
// only a guess is never solid, and the halves only meet when two methods
// really agree. Old readings (face lost, replay ended) keep their last shape
// and dim; the flag windows say why (web/ui/flags.js).
//
// Pure helpers first (tested in node by tests/js_numeral.mjs), then the drawing.

export const STATES = ["collecting", "best guess", "likely", "clear"];
export const PX_PER_BPM = 12; // sideways shift for every beat a minute of disagreement
export const MAX_SHIFT = 96; // ...at most (8 beats a minute and more all look "far apart")

const finite = (v) => typeof v === "number" && Number.isFinite(v);

/** How the digits are drawn in each state. */
export function formOf(state) {
  return { collecting: "hatched", "best guess": "outline", likely: "grey", clear: "solid" }[state] ?? "hatched";
}

/**
 * What to draw.
 *   state    one of STATES
 *   bpm      the rate on display (the followed rate); null while collecting, or when only the 10 s reading exists
 *   reading  the newest 10 s reading's own number, or null if it has none
 *   scale    1 on the desktop; the phone's numeral is smaller, and so are its shifts
 * Returns { text, upper, lower, shift, fused }:
 *   text     the digits (whole beats a minute); "" without a number (hatched blocks are drawn instead)
 *   upper    the upper half's form; lower: the lower half's
 *   shift    px the lower half sits to the right (+) or left (-)
 *   fused    true when the halves meet (the line between them disappears)
 */
export function splitNumeral({ state, bpm, reading = null, scale = 1 }) {
  const known = STATES.includes(state) ? state : "collecting";
  if (known !== "collecting" && !finite(bpm) && finite(reading)) {
    // Only the 10 s reading exists (a source the rate cannot be followed on): its digits in
    // the lower half, the upper half hatched. One method alone is never drawn solid.
    return { text: String(Math.round(reading)), upper: "hatched", lower: known === "clear" ? "grey" : formOf(known), shift: 0, fused: false };
  }
  if (known === "collecting" || !finite(bpm)) {
    return { text: "", upper: "hatched", lower: "hatched", shift: 0, fused: false };
  }
  const form = formOf(known);
  const text = String(Math.round(bpm));
  if (known === "clear") return { text, upper: form, lower: form, shift: 0, fused: true }; // "clear" IS the two agreeing
  if (!finite(reading)) return { text, upper: form, lower: "hatched", shift: 0, fused: false };
  const apart = reading - bpm;
  const shift = Math.sign(apart) * Math.min(MAX_SHIFT, Math.abs(apart) * PX_PER_BPM) * scale;
  return { text, upper: form, lower: form, shift: Math.round(shift), fused: false };
}

// ---- drawing ------------------------------------------------------------------------------

/**
 * Build the numeral inside `el` (give it a size in CSS; --numeral-size sets the digits' height).
 * Returns { set({state, bpm, reading, old, collected}) }. Text changes at most as often as it is
 * called: digits swap, they never count through numbers that were not measured.
 * collected: { seconds, needed } while collecting, shown as "8 of 20 s".
 */
export function createNumeral(el, { scale = 1 } = {}) {
  el.classList.add("numeral");
  el.innerHTML = `
    <div class="half upper" aria-hidden="true"></div>
    <div class="half lower" aria-hidden="true"></div>
    <div class="hair"></div>
    <span class="tag t60 engraved"><span>LAST</span> <span>MINUTE</span></span>
    <span class="tag t10 engraved"><span>LAST 10 s</span><b></b></span>
    <span class="tag count engraved"></span>`;
  const upper = el.querySelector(".upper");
  const lower = el.querySelector(".lower");
  const t10 = el.querySelector(".t10 b");
  const count = el.querySelector(".count");
  el.setAttribute("role", "img");
  return {
    set({ state, bpm, reading = null, old = false, collected = null }) {
      const d = splitNumeral({ state, bpm, reading, scale });
      // No number yet: two hatched blocks where the digits will be (never a made-up number).
      if (d.text) upper.textContent = lower.textContent = d.text;
      else upper.innerHTML = lower.innerHTML = "<i></i><i></i>";
      count.textContent = !d.text && finite(collected?.seconds) && finite(collected?.needed)
        ? `${Math.floor(collected.seconds)} of ${Math.round(collected.needed)} s` : "";
      upper.dataset.form = d.upper;
      lower.dataset.form = d.lower;
      lower.style.setProperty("--shift", `${d.shift}px`);
      el.dataset.fused = d.fused ? "1" : "0";
      el.classList.toggle("is-old", !!old);
      t10.textContent = finite(reading) && state !== "collecting" ? String(Math.round(reading)) : "";
      el.setAttribute("aria-label", d.text
        ? `Estimated heart rate ${d.text} beats a minute, ${state}${old ? ", last reading, not live" : ""}`
        : "Estimated heart rate: no number yet");
    },
  };
}

/** The four states named in a row, each over a bar: the current one lit, the bars filled up to it. */
export function createLadder(el) {
  el.classList.add("ladder");
  el.replaceChildren(...STATES.map((s) => Object.assign(document.createElement("span"), { textContent: s })));
  return {
    set(state) {
      const at = STATES.indexOf(state); // -1: no state to show, nothing lit
      [...el.children].forEach((c, i) => {
        c.classList.toggle("on", i === at);
        c.classList.toggle("reached", at >= 0 && i <= at); // the bars fill up to the current state
      });
    },
  };
}
