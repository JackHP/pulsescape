// The words under the heart rate: how far the estimate can be trusted, and why not.
// Its own file so that it can be tested without a page (tests/js_quality.mjs).

const PROBLEM_TEXT = {
  gaps: "no estimate: too many gaps in the last 10 s",
  jump: "no estimate: sudden brightness or colour change in the last 10 s",
  no_signal: "no estimate: no pulse-like signal",
};

// belief: the server's check on the whole-face rate (pulsescape/confidence/believe.py): does
// the rhythm have blood's colours, do all parts of the face show it, is it not the face's own
// movement? A rhythm can stand well out of the noise (high SNR) and still not be a pulse, so
// "not believed" outranks a good SNR. null/undefined = not checked (patches, or an old recording).
export function quality(snr, problem = null, faceLost = 0, belief = null) {
  if (problem === "face_lost") return [`no estimate: face not found for ${faceLost.toFixed(0)} s`, "dim"];
  if (problem) return [PROBLEM_TEXT[problem] ?? `no estimate (${problem})`, "dim"];
  if (snr == null) return ["no estimate", "dim"];
  if (snr >= 0 && belief && !belief.believed) {
    return [`unclear: a rhythm, but not believable as a pulse: ${belief.reason ?? "it fails the checks"} · SNR ${snr.toFixed(1)} dB`, "bad"];
  }
  if (snr >= 3) return [`clear signal · SNR ${snr.toFixed(1)} dB`, "ok"];
  if (snr >= 0) return [`weak signal · SNR ${snr.toFixed(1)} dB`, "warn"];
  return [`unclear: more noise than pulse · SNR ${snr.toFixed(1)} dB`, "bad"];
}

// What goes in the big number and the line under it, from a results message.
// r.shown (pulsescape/livebelief.py) names the one rate to show and a word for how sure. The
// NUMBER is the rate followed over the last minute (the "tracker") whenever there is one: on
// the recordings with a reference rate it was the most accurate number. The word:
//   clear       the 10 s reading is out of the noise, believed, and agrees with the tracker
//   likely      the tracker's rate, when the tracker is sure of it (0.7 or more)
//   best guess  the tracker's rate otherwise, with the main doubt
// The rule: show the best rate there is, and say how sure, instead of showing nothing.
export function headline(r) {
  const face = r.series?.face;
  const s = r.shown;
  const collecting = r.status === "warming_up";
  const [qText, qClass] = collecting ? ["collecting", "dim"] : quality(face?.snr_db, r.problem, r.face_lost_s ?? 0, r.belief);
  if (!s || s.source !== "tracker") {
    // A source without skin regions can't be checked for believability: say so next to the SNR.
    const note = r.belief_note && face?.bpm != null ? ` · ${r.belief_note}` : "";
    return { bpm: collecting ? null : face?.bpm ?? null, text: qText + note, cls: qClass };
  }
  // The 10 s reading's own number is named whenever it has one: it can differ from the rate shown.
  const own = face?.bpm != null ? `${Number(face.bpm).toFixed(0)} a minute, ` : "";
  const reading = collecting ? `the 10 s reading is still collecting (${r.seconds} of ${r.needed} s)` : `10 s reading: ${own}${qText}`;
  if (s.word === "clear") {
    // Two methods, one answer: the rate followed over time and the 10 s reading.
    return { bpm: s.bpm, text: `clear: followed over the last minute, and the 10 s reading agrees · ${reading}`, cls: "ok" };
  }
  if (s.word === "likely") {
    return { bpm: s.bpm, text: `likely: followed over the last minute, and settled · ${reading}`, cls: "warn" };
  }
  return { bpm: s.bpm, text: `best guess, not confirmed${s.why ? `: ${s.why}` : ""} · ${reading}`, cls: "warn" };
}
