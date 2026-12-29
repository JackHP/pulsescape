// From the server's messages to what the instrument shows: the split numeral,
// the three flag windows and the one note line. Pure functions, no page:
// tested in node (tests/js_reading.mjs), used by the viewer and, later, the phone.
//
// The server already decides everything that matters here (pulsescape/livebelief.py):
//   results.shown   the one rate to show: { bpm, word, source, why }
//                   word = "clear" | "likely" | "best guess" when the rate was
//                   FOLLOWED over the last minute (source "tracker");
//                   "clear" | "weak" | "unclear" when there is only the newest
//                   10-second reading (source "window": a source without skin regions)
//   results.series.face.bpm   the 10-second reading's own number
//   results.problem           why there is no rate ("face_lost", "gaps", "jump", "no_signal")
//   status.phone              where the data comes from ("connected", "replaying", ...)
// This file only translates that into drawings. It never makes a reading look
// surer than the server said:
//   - solid and fused ("clear") needs BOTH methods: the followed rate and the
//     10 s reading agreeing. A source with only the 10 s reading can be at
//     most "likely", however clear that reading is, because nothing confirms it.
//   - no rate now = no digits now. The caller may keep the LAST reading on
//     screen, dimmed, while a flag says why (old data is shown as old).

import { STATES } from "./numeral.js";

/** The server sends results twice a second; silence longer than this means what is on screen is old. */
export const SILENT_AFTER_S = 3;

const finite = (v) => typeof v === "number" && Number.isFinite(v);
/** 83 -> "1:23" */
export const clock = (s) => (finite(s) ? `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}` : "");

/**
 * What the numeral shows for one "results" message.
 * Returns { has, state, bpm, reading, collected, why }:
 *   has        is there a rate to draw right now
 *   state      "collecting" | "best guess" | "likely" | "clear", or null (no rate, and not collecting)
 *   bpm        the followed rate (the upper half), or null
 *   reading    the 10 s reading's own number (the lower half), or null
 *   collected  { seconds, needed } while the first seconds are being collected
 *   why        the main doubt behind a best guess, in the server's words
 */
export function numeralFrom(r) {
  const none = { has: false, state: null, bpm: null, reading: null, collected: null, why: null };
  if (!r || typeof r !== "object") return { ...none, state: "collecting" };
  const collecting = r.status === "warming_up";
  const collected = collecting && finite(r.seconds) && finite(r.needed) ? { seconds: r.seconds, needed: r.needed } : null;
  if (r.status !== "ok" && !collecting) return none; // no frames, or the server could not compute
  const face = r.series?.face;
  // The 10 s reading has a number of its own only when that window is usable.
  const reading = !collecting && r.valid !== false && !r.problem && finite(face?.bpm) ? face.bpm : null;
  const s = r.shown;
  if (s?.source === "tracker" && finite(s.bpm) && STATES.includes(s.word) && s.word !== "collecting") {
    return { has: true, state: s.word, bpm: s.bpm, reading, collected, why: s.word === "best guess" ? s.why ?? null : null };
  }
  if (reading != null && s?.source !== "tracker") {
    // Only the 10 s reading (no followed rate to confirm it): at most "likely".
    const state = s?.word === "clear" ? "likely" : "best guess";
    return { has: true, state, bpm: null, reading, collected: null, why: state === "best guess" ? s?.why ?? null : null };
  }
  return { ...none, state: collecting ? "collecting" : null, collected };
}

/**
 * The same for the phone, which gets (or works out itself) the short "estimate" message
 * (pulsescape/hub.py estimate_for_phone, web/engine/live.js estimateForPhone):
 *   bpm, clarity, source   the one rate to show, its word, and whether it was followed
 *   reading                the 10-second reading's own number
 * It is turned back into the shape numeralFrom() reads, so both screens follow ONE set of rules.
 */
export function numeralFromEstimate(e) {
  if (!e || typeof e !== "object") return numeralFrom(null);
  return numeralFrom({
    status: e.status, seconds: e.seconds, needed: e.needed, problem: e.problem ?? null,
    series: { face: { bpm: e.reading ?? null } },
    shown: { bpm: e.bpm ?? null, word: e.clarity ?? null, source: e.source ?? null, why: e.why ?? null },
  });
}

/** An estimate older than this is no longer what the phone is measuring now. */
export const ESTIMATE_OLD_AFTER_S = 3;

/**
 * A face narrower than this in the camera's picture (pixels, ear to ear) is called small. Two
 * reasons, both measured with the phone on a tripod 165 m away (face 10 to 14 px):
 * each patch of skin then holds only a handful of pixels (7 at 14 px), and the face's outline
 * jitters by about a quarter of a pixel a frame by itself, with the phone perfectly still. The
 * steadiness meter (web/phone/aim.js) calls a face "shaky" above 0.7% of its width a frame, which
 * that jitter alone reaches for any face under about 36 px: there "shaky" says nothing about
 * the phone.
 */
export const SMALL_FACE_PX = 40;
/**
 * The phone's own turning (its motion sensors, degrees a second over the last second) below
 * which the phone is standing still. Same takes: 0.1 to 0.4 on the tripod, 6 in a hand standing
 * still, 13 to 28 in a hand while walking.
 */
export const PHONE_STILL_BELOW = 1.0;

/**
 * The phone's three flag windows (pc, face, data) and its note.
 *   started    Start was pressed and the camera runs
 *   link       { mode: "undecided" | "pc" | "phone", open, wasOpen }: where the frames go
 *              ("phone" = no PC answered: the session is kept on this phone)
 *   estimate   the last estimate message (the phone's own, or the PC's), ageS = its age in seconds
 *   aim        the steadiness meter's state ({ verdict: "no face" | "steady" | "moving" | "shaky",
 *              faceWidth: the face's width in the picture's pixels })
 *   turn       how fast the phone itself is turning, degrees a second (motion.js); not a number
 *              when its sensors are off or not allowed
 *   searching  a far, small face is being looked for in cut-outs of the picture
 *   runningS   seconds since Start
 * Returns { pc, face, data, old, note } like flagsFrom(): old = the number on screen is not live.
 *
 * The face's outline moving in the picture has three possible causes, and the flag names the one
 * it is: SHAKY (the phone is moving: its own sensors say so, or they say nothing and the face is
 * large enough for the meter to be believed), SMALL FACE (see SMALL_FACE_PX), FACE MOVING (the
 * phone stands still, so it is the person). None of them stops the estimate: the rate followed
 * over time carries on through all three, less sure. So while a rate is on screen the note says
 * "less sure", and only without one does it say what to do about it.
 */
export function phoneFlagsFrom({ started = false, link = {}, estimate = null, ageS = Infinity, aim = null, turn = NaN, searching = false, runningS = 0 } = {}) {
  const out = { pc: null, face: null, data: null, old: false, note: "" };
  if (!started) return out;
  const fresh = estimate && ageS <= ESTIMATE_OLD_AFTER_S;
  const rate = numeralFromEstimate(fresh ? estimate : null).has; // is a rate on screen now?

  // ---- pc: only when the frames are not going to a PC
  if (link.mode === "phone") Object.assign(out, { pc: "NO PC", note: "No PC in reach. This session is kept on the phone." });
  else if (link.mode === "pc" && !link.open) Object.assign(out, { pc: "PC LOST", note: "The PC does not answer. Trying again." });

  // ---- face
  const shaky = aim?.verdict === "shaky";
  const small = finite(aim?.faceWidth) && aim.faceWidth < SMALL_FACE_PX;
  const phoneStill = finite(turn) && turn < PHONE_STILL_BELOW;
  const phoneMoves = finite(turn) && !phoneStill;
  const lessSure = (what) => `${what}: the estimate is less sure.`;
  if (aim?.verdict === "no face") {
    Object.assign(out, searching ? { face: "SEARCHING", note: "Looking for a far face. Tap it on the picture to help." }
      : { face: "NO FACE", note: "No face found." });
  } else if (estimate?.problem === "face_lost" && ageS <= ESTIMATE_OLD_AFTER_S) {
    Object.assign(out, { face: "FACE LOST", note: "Face not found." });
  } else if (shaky && (phoneMoves || (!phoneStill && !small))) {
    Object.assign(out, { face: "SHAKY", note: rate ? lessSure("Shaky picture") : "Too shaky to measure. Hold the phone steadier, or prop it up." });
  } else if (small) {
    Object.assign(out, { face: "SMALL FACE", note: rate ? lessSure("The face is small in the picture") : "The face is small in the picture. Zoom in or move closer." });
  } else if (shaky) {
    Object.assign(out, { face: "FACE MOVING", note: rate ? lessSure("The face is moving in the picture") : "The face is moving in the picture. Keep still for a moment." });
  }

  // ---- data
  if (!fresh && runningS > ESTIMATE_OLD_AFTER_S + 2) {
    // Nothing has worked out a rate for some seconds (the phone's own maths stopped, and no PC).
    // (The phone's windows are narrow: the seconds go in the note.)
    Object.assign(out, { data: finite(ageS) ? "NO UPDATE" : "NO ESTIMATE", old: true,
      note: out.note || (finite(ageS) ? `No new estimate for ${Math.round(ageS)} s.` : "No estimate is being worked out.") });
  } else if (fresh && estimate.status === "no_frames") {
    Object.assign(out, { data: "NO FRAMES", old: true, note: "No frames are arriving." });
  } else if (fresh && estimate.problem === "gaps") {
    Object.assign(out, { data: "GAPS", note: out.note || "Too many gaps in the last 10 seconds." });
  } else if (fresh && estimate.problem === "jump") {
    Object.assign(out, { data: "LIGHT JUMPED", note: out.note || "The light or the picture jumped." });
  } else if (fresh && estimate.problem === "no_signal") {
    Object.assign(out, { data: "NO SIGNAL", note: out.note || "No pulse-like signal in the last 10 seconds." });
  }
  return out;
}

/**
 * What the three flag windows and the note say.
 *   status    the last "status" message ({ phone, simulated, replay })
 *   results   the last "results" message of any kind
 *   silentS   seconds since the server last sent results
 *   demo      the page is showing made-up demo data
 * Returns { source, face, data, old, note }: a flag's words per window (null =
 * nothing to report), note = one short line, and old = NOTHING on screen is
 * live any more (the source stopped). A flag about the face or the data does
 * not by itself make the reading old: the rate followed over the last minute
 * can carry on through a light jump. Whether the numeral is old is the
 * caller's to say: it is when there is no rate now and the last one is kept.
 */
export function flagsFrom({ status = {}, results = null, silentS = 0, demo = false } = {}) {
  const out = { source: null, face: null, data: null, old: false, note: "" };
  const phone = status?.phone ?? "waiting";
  const live = phone === "connected" || phone === "replaying";

  // ---- source: where the data comes from, whenever that is not "a phone, live"
  if (demo) out.source = "DEMO DATA";
  else if (phone === "server unreachable") Object.assign(out, { source: "NO SERVER", old: true, note: "Server unreachable." });
  else if (phone === "waiting") Object.assign(out, { source: "NO PHONE", note: "No phone yet. Setup replays a recording." });
  else if (phone === "disconnected") Object.assign(out, { source: "PHONE GONE", old: true, note: "Phone disconnected." });
  else if (phone === "replaying") out.source = `REPLAY ${clock((results?.replay ?? status.replay)?.position_s)}`.trim();
  else if (phone === "replay finished") Object.assign(out, { source: "REPLAY END", old: true, note: "Replay finished." });
  else if (phone === "replay stopped") Object.assign(out, { source: "REPLAY STOPPED", old: true, note: "Replay stopped." });
  else if (phone === "replay failed") Object.assign(out, { source: "REPLAY FAILED", old: true, note: "Replay failed. See the server window." });
  else if (status?.simulated) out.source = "SIMULATOR";
  if (!live || demo) return out; // nothing is arriving: the face and data windows have nothing to add

  // ---- face
  if (results?.problem === "face_lost") {
    Object.assign(out, { face: `FACE LOST ${Math.round(results.face_lost_s ?? 0)} s`, note: "Face not found." });
  } else if (results?.status === "warming_up" && finite(results.face_fraction) && results.face_fraction < 0.5) {
    out.face = "NO FACE";
  }

  // ---- data
  if (results?.status === "no_frames") {
    Object.assign(out, {
      data: finite(results.idle_s) ? `NO FRAMES ${Math.round(results.idle_s)} s` : "NO FRAMES", old: true,
      note: finite(results.idle_s) ? "No frames from the phone. Is its screen locked?" : "Phone connected. Waiting for its first frames.",
    });
  } else if (results?.status === "error") {
    Object.assign(out, { data: "SERVER ERROR", old: true, note: "The server could not compute." });
  } else if (results && silentS > SILENT_AFTER_S) {
    Object.assign(out, { data: `NO UPDATE ${Math.round(silentS)} s`, old: true, note: "Nothing from the server." });
  } else if (results?.problem === "gaps") {
    Object.assign(out, { data: "GAPS", note: "Too many gaps in the last 10 seconds." });
  } else if (results?.problem === "jump") {
    Object.assign(out, { data: "LIGHT JUMPED", note: "The light or the picture jumped." });
  } else if (results?.problem === "no_signal") {
    Object.assign(out, { data: "NO SIGNAL", note: "No pulse-like signal in the last 10 seconds." });
  }
  return out;
}

/** The time of day for the note, "14:32:05": hours, minutes, seconds as the screen's own clock has them. */
export const clockText = (date) => [date.getHours(), date.getMinutes(), date.getSeconds()].map((v) => String(v).padStart(2, "0")).join(":");

/**
 * The one note line: a flag's note first, else the doubt behind a best guess, else nothing.
 * kept: the numeral on screen is the LAST reading, kept and dimmed. Said only when it is so:
 * a page opened after the phone left has no last reading to show.
 * keptAt: the time of day that kept reading was last shown live (clockText), if known; the
 * note then says which reading it is, so old data carries its time.
 */
export function noteFrom(flags, numeral, kept = false, keptAt = "") {
  const last = keptAt ? `Showing the reading of ${keptAt}, dimmed.` : "Showing the last reading, dimmed.";
  if (flags?.note) return kept ? `${flags.note} ${last}` : flags.note;
  if (kept) return last;
  if (numeral?.state === "best guess" && numeral.why) return `Best guess: ${numeral.why}.`;
  return "";
}
