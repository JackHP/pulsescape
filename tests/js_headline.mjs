// Node check of the one rate the pages show and its words: the viewer's headline
// (web/viewer/quality.js) and the phone's estimate line (web/phone/aim.js), for the rates that
// come from following the pulse over time. Prints one JSON line for tests/test_track.py.
import { estimateText } from "../web/phone/aim.js";
import { headline } from "../web/viewer/quality.js";

const jumped = { status: "ok", series: { face: { bpm: null, snr_db: null } }, problem: "jump", face_lost_s: 0 };
const moves = "it matches how the face moves in the picture";
console.log(JSON.stringify({
  viewer: {
    clear: headline({ status: "ok", series: { face: { bpm: 70, snr_db: 8 } }, problem: null, belief: { believed: true },
      shown: { bpm: 68.5, word: "clear", why: null, source: "tracker" } }),
    // A clear 10 s reading that the tracker does not agree with: the tracker's rate, not as "clear".
    apart: headline({ status: "ok", series: { face: { bpm: 70, snr_db: 8 } }, problem: null, belief: { believed: true },
      shown: { bpm: 64, word: "likely", why: null, source: "tracker" } }),
    // No skin regions: nothing follows the rate over time, the 10 s reading stands alone.
    noRegions: headline({ status: "ok", series: { face: { bpm: 70, snr_db: 8 } }, problem: null, belief: null,
      shown: { bpm: 70, word: "clear", why: null, source: "window" } }),
    likely: headline({ ...jumped, shown: { bpm: 66.2, word: "likely", why: null, source: "tracker" } }),
    guess: headline({ ...jumped, shown: { bpm: 61.5, word: "best guess", why: moves, source: "tracker" } }),
    early: headline({ status: "warming_up", seconds: 6.1, needed: 12, shown: { bpm: 72, word: "best guess", why: null, source: "tracker" } }),
    collecting: headline({ status: "warming_up", seconds: 2, needed: 12, shown: { bpm: null, word: null, why: null, source: null } }),
    none: headline({ ...jumped, shown: { bpm: null, word: null, why: "jump", source: null } }),
  },
  phone: {
    likely: estimateText({ status: "ok", bpm: 66.2, clarity: "likely", why: null }, 100),
    guess: estimateText({ status: "ok", bpm: 61.5, clarity: "best guess", why: moves }, 100),
    plainGuess: estimateText({ status: "ok", bpm: 61.5, clarity: "best guess", why: null }, 100),
    early: estimateText({ status: "warming_up", seconds: 6.1, needed: 12, bpm: 72, clarity: "best guess", why: null }, 100),
    old: estimateText({ status: "ok", bpm: 66.2, clarity: "likely" }, 5000),
  },
}));
