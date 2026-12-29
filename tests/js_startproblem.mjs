// Unit tests for web/phone/startproblem.js: every way Start can fail says what to do about it.
// No browser. Run by tests/test_ui.py; one line per check, exits 1 on the first failure.
import assert from "node:assert/strict";
import { startProblem } from "../web/phone/startproblem.js";

let passed = 0;
function check(name, fn) {
  try {
    fn();
  } catch (err) {
    console.error(`FAIL ${name}\n${err.stack}`);
    process.exit(1);
  }
  passed++;
  console.log(`ok ${name}`);
}
const error = (name, message) => Object.assign(new Error(message), { name });

const FORESEEN = [
  ["refused, in Safari's words", error("NotAllowedError", "The request is not allowed by the user agent or the platform in the current context, possibly because the user denied permission."), "refused"],
  ["refused, in Chrome's words", error("NotAllowedError", "Permission denied"), "refused"],
  ["in use by another app", error("NotReadableError", "Could not start video source"), "busy"],
  ["no camera", error("NotFoundError", "Requested device not found"), "none"],
  ["a lens that is gone", error("OverconstrainedError", ""), "none"],
  ["not over https", new Error("camera API unavailable (the page must be opened over https)"), "insecure"],
  ["the tracking files were never fetched", new Error("face-tracking files are missing on the PC. Run there: ..."), "files"],
  ["the PC went away, Safari", new TypeError("Load failed"), "network"],
  ["the PC went away, Chrome", new TypeError("Failed to fetch"), "network"],
];
for (const [name, err, kind] of FORESEEN) {
  check(name, () => {
    const p = startProblem(err);
    assert.equal(p.kind, kind);
    assert.ok(p.steps.length >= 1 && p.steps.every((s) => s.endsWith(".") || s.includes("pulsescape vendor")), "says what to do");
    assert.ok(p.short.length <= 60, `short enough for the note: ${p.short.length}`);
    assert.ok(!/Error|user agent|API/.test([p.short, p.title, ...p.steps].join(" ")), "no browser jargon");
  });
}

check("an error nobody foresaw keeps the browser's own words", () => {
  const p = startProblem(new Error("something odd"));
  assert.equal(p.kind, "other");
  assert.ok(p.short.includes("something odd") && p.steps[0].includes("something odd"));
});

check("no error object at all still says something", () => {
  assert.ok(startProblem(undefined).short.length > 10);
  assert.ok(startProblem("just text").short.includes("just text"));
});

console.log(`${passed} checks passed`);
