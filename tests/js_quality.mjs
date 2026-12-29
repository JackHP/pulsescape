// Node check of the words shown with a heart rate: the viewer's (web/viewer/quality.js) and the
// phone's (web/phone/aim.js) when the server does not believe a rhythm is a pulse.
// Prints one JSON line for tests/test_believe.py.
import { estimateText } from "../web/phone/aim.js";
import { quality } from "../web/viewer/quality.js";

const yes = { believed: true, confidence: 0.93, reason: null };
const no = { believed: false, confidence: 0.0, reason: "its colours are not blood's, more like a change in light or shading" };
console.log(JSON.stringify({
  believed: quality(8.2, null, 0, yes),
  notChecked: quality(8.2, null, 0, null),
  notBelieved: quality(8.2, null, 0, no),
  noisy: quality(-2, null, 0, no),
  weak: quality(1.2, null, 0, yes),
  lost: quality(8.2, "face_lost", 3, yes),
  phone: estimateText({ status: "ok", bpm: 88, snr_db: 8.2, clarity: "unclear", why: "it matches how the face moves in the picture" }, 100),
}));
