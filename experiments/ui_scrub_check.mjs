// The recording's slider on the new screen: drag it, and the replay goes on from there.
//
//   node experiments/ui_scrub_check.mjs <chrome.exe> [folder for pictures]
//
// A spare server with throwaway folders; a fake phone with a known pulse (72) makes a recording
// of 100 s there; the page replays it, and the handle is dragged with the mouse, as a hand would:
//   to 1:20   the reading and the face's map of that moment must be there within 3 s
//             (a replay from the start needs 12 s for a reading and 20 s for a map)
//   to 0:05   the first seconds are still being collected there: at most a best guess, no map
//   to 1:35   and left to run out; after the end the slider still works: to 0:50
// It also checks that the slider is empty without a recording, that the arrow keys step 5 s,
// that the page's letter keys still work after a drag, and that no part of the screen moved.
// Nothing of the owner's is read or changed. Takes about three and a half minutes.
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REPO, killTree, openBrowser, python, spareServer, wait } from "./ui_check_lib.mjs";

const [browser, outDir = join(REPO, "experiments", "scratch", "ui_scrub_check")] = process.argv.slice(2);
if (!browser) {
  console.error("usage: node experiments/ui_scrub_check.mjs <chrome.exe> [folder for pictures]");
  process.exit(2);
}
const BPM = 72;
const LENGTH_S = 100;

// What the page shows right now, read from the page itself.
const PROBE = `(() => {
  const q = (s) => document.querySelector(s);
  const rect = (s) => { const r = q(s).getBoundingClientRect(); return s + " " + [r.x, r.y, r.width, r.height].map((v) => Math.round(v * 10) / 10).join(","); };
  const el = q("#scrubber");
  const seconds = (text) => { const m = /^(\\d+):(\\d\\d)$/.exec(text); return m ? Number(m[1]) * 60 + Number(m[2]) : null; };
  const source = [...document.querySelectorAll("#flags .flag")].map((f) => (f.dataset.down === "1" ? f.querySelector(".down span").textContent : null))[0];
  return JSON.stringify({
    lit: q("#ladder .on")?.textContent ?? null, digits: q("#numeral .upper").textContent, old: q("#numeral").classList.contains("is-old"),
    source, replayAt: seconds((source ?? "").replace(/^REPLAY /, "")),
    disabled: el.disabled, max: Number(el.max), value: Number(el.value), at: seconds(q("#scrubat").textContent), atText: q("#scrubat").textContent,
    end: q("#scrubend").textContent, done: q("#scrubdone").getBoundingClientRect().width, track: q("#scrubtrack").getBoundingClientRect().toJSON(),
    builder: q("#builder").classList.contains("on"), note: q("#note .value").textContent,
    rects: ["#numeral", "#ladder", "#scale", "#note", "#face", "#face3d", "#key", "#caption", "#scrub", "#scrubtrack", "#scrubber", "#recorder", "#flags", ".plate", "#views", "#region", "#builder"].map(rect),
    heard: window.__heard ?? null,
  });
})()`;
// A listener of the check's own on the same server: what was the first results and the first map after each jump?
const LISTEN = `(() => {
  window.__heard = { run: null, results: null, map: null, statuses: [] };
  const w = new WebSocket("wss://" + location.host + "/ws/viewer");
  w.onmessage = (ev) => {
    const m = JSON.parse(ev.data), h = window.__heard;
    if (m.type === "status") {
      h.statuses.push(m.phone);
      if (m.replay && m.replay.run !== h.run) Object.assign(h, { run: m.replay.run, results: null, map: null, at: performance.now(), from: m.replay.position_s });
    } else if (m.type === "results" && !h.results) h.results = { status: m.status, word: m.shown?.word ?? null, bpm: m.shown?.bpm ?? null, afterMs: Math.round(performance.now() - h.at) };
    else if (m.type === "map" && !h.map) h.map = { status: m.status, bpm: m.bpm ?? null, afterMs: Math.round(performance.now() - h.at) };
  };
  return 1;
})()`;

const work = mkdtempSync(join(tmpdir(), "pulsescape-scrub-"));
mkdirSync(outDir, { recursive: true });
let server = null, page = null, sim = null;
const problems = [];
const need = (ok, what) => { if (!ok) problems.push(what); return ok; };
try {
  server = await spareServer(work);
  const { port, env } = server;
  console.log(`making a recording of ${LENGTH_S} s with the fake phone (pulse ${BPM})...`);
  sim = spawn(python, ["-m", "pulsescape", "simulate", "--bpm", String(BPM), "--seconds", String(LENGTH_S), "--port", String(port)], { cwd: REPO, stdio: "ignore", env });
  await new Promise((resolve) => sim.once("exit", resolve));
  sim = null;
  await wait(1500); // the server closes the recording when the phone has gone

  page = await openBrowser(browser, ["--window-size=1920,1080"], join(work, "profile"));
  const { send, evaluate } = page;
  const look = async () => JSON.parse(await evaluate(PROBE));
  const until = async (what, test, seconds = 20) => {
    for (let i = 0; i < seconds * 5; i++) {
      const l = await look();
      if (test(l)) return l;
      await wait(200);
    }
    problems.push(`timed out waiting for ${what}`);
    return look();
  };
  const shoot = (name) => page.shoot(join(outDir, `${name}.png`));
  const mouse = (type, x, y, buttons) => send("Input.dispatchMouseEvent", { type, x, y, button: "left", buttons, clickCount: 1 });
  const key = async (name, code, vk) => {
    await send("Input.dispatchKeyEvent", { type: "keyDown", key: name, code, windowsVirtualKeyCode: vk });
    await send("Input.dispatchKeyEvent", { type: "keyUp", key: name, code, windowsVirtualKeyCode: vk });
  };
  // Take the handle where it is and carry it to a moment of the recording, in steps, then let go.
  const drag = async (toS, { holdMs = 0 } = {}) => {
    const l = await look();
    const x = (s) => l.track.x + (s / l.max) * l.track.width;
    const y = l.track.y + l.track.height / 2;
    const from = x(l.value), to = x(toS);
    await mouse("mousePressed", from, y, 1);
    for (let k = 1; k <= 12; k++) {
      await mouse("mouseMoved", from + ((to - from) * k) / 12, y, 1);
      await wait(25);
    }
    const held = await look(); // the hand is at the place, not yet let go
    if (holdMs) await wait(holdMs);
    const rested = holdMs ? await look() : null;
    await mouse("mouseReleased", to, y, 0);
    return { held, rested };
  };

  await send("Page.enable");
  await send("Runtime.enable");
  await send("Emulation.setDeviceMetricsOverride", { width: 1920, height: 1080, deviceScaleFactor: 1, mobile: false });
  await send("Page.navigate", { url: `https://localhost:${port}/ui/preview/viewer.html` });
  for (let i = 0; i < 80 && (await evaluate("document.documentElement.dataset.ready")) !== "1"; i++) await wait(250);
  await evaluate(LISTEN);
  await wait(1200);

  // ---- no recording: an empty track
  const empty = await look();
  await shoot("1-no-recording");
  need(empty.disabled && empty.atText === "" && empty.end === "" && empty.done === 0, `without a recording the slider should be empty and off: ${JSON.stringify({ disabled: empty.disabled, at: empty.atText, end: empty.end, done: empty.done })}`);
  const rects0 = empty.rects.join(" | ");

  // ---- replay it from the start
  await evaluate(`document.getElementById("setup").click(); 1`);
  for (let i = 0; i < 40 && !(await evaluate(`document.querySelectorAll("#rec option").length`)); i++) await wait(250);
  await evaluate(`(() => { document.getElementById("speed").value = "1"; document.getElementById("play").click(); return 1; })()`);
  const running = await until("the replay to run", (l) => l.replayAt >= 3, 15);
  await shoot("2-replaying");
  console.log(`replaying: slider ${running.atText} of ${running.end}, source window "${running.source}"`);
  need(!running.disabled && Math.abs(running.max - LENGTH_S) < 3, `the slider should be on and ${LENGTH_S} s long, not ${running.max} (off: ${running.disabled})`);
  need(running.at != null && Math.abs(running.at - running.replayAt) <= 1, `the slider's time (${running.atText}) should be the replay's (${running.source})`);
  need(["collecting", "best guess"].includes(running.lit), `3 s into a replay from the start there is at most a best guess, not "${running.lit}"`);

  // ---- drag to 1:20: the reading and the map of that moment, at once
  const d1 = await drag(80, { holdMs: 1500 });
  need(d1.held.at === 80 || d1.held.at === 79, `while held at 1:20 the slider's time should say so, not ${d1.held.atText}`);
  need(d1.rested.heard.from >= 79 && d1.rested.heard.from <= 81, `resting the hand should already ask the server to go there (it went to ${d1.rested.heard.from})`);
  const runsBefore = d1.rested.heard.run;
  const at80 = await until("the reading at 1:20", (l) => l.heard.results && l.heard.map && l.replayAt >= 80 && /^\d+$/.test(l.digits), 8);
  await shoot("3-dragged-to-1-20");
  console.log(`dragged to 1:20: first results after ${at80.heard.results?.afterMs} ms (${at80.heard.results?.status}, ${at80.heard.results?.word} ${at80.heard.results?.bpm}), first map after ${at80.heard.map?.afterMs} ms (${at80.heard.map?.status}); screen: ${at80.digits} ${at80.lit}, slider ${at80.atText}, "${at80.source}"`);
  need(at80.heard.run === runsBefore, `letting go at the place the hand rested at should not ask again (replay ${runsBefore} -> ${at80.heard.run})`);
  need(at80.heard.results?.status === "ok" && at80.heard.results.afterMs < 3000, `the first results after the jump should be a reading, within 3 s: ${JSON.stringify(at80.heard.results)}`);
  need(at80.heard.map?.status === "ok" && at80.heard.map.afterMs < 3000, `the first map after the jump should be a map, within 3 s: ${JSON.stringify(at80.heard.map)}`);
  need(Math.abs(Number(at80.digits) - BPM) <= 2 && ["clear", "likely"].includes(at80.lit), `at 1:20 the screen should show about ${BPM}, clear or likely: "${at80.digits}" ${at80.lit}`);
  need(at80.at >= 80 && at80.at <= 84, `the slider should now run on from 1:20, not ${at80.atText}`);
  need(!at80.heard.statuses.includes("replay stopped"), "a jump should not say REPLAY STOPPED on the way");

  // ---- the page's letter keys still work with the slider in focus; the arrow keys step 5 s
  await key("b", "KeyB", 66);
  await wait(300);
  need((await look()).builder, "after a drag, the key B should still bring up the builder's row");
  await key("b", "KeyB", 66);
  const beforeArrow = await look();
  await key("ArrowLeft", "ArrowLeft", 37);
  const afterArrow = await until("the arrow key's jump", (l) => l.heard.run > beforeArrow.heard.run && l.heard.results, 8);
  console.log(`arrow left at ${beforeArrow.atText}: the replay went to ${afterArrow.heard.from} s`);
  need(Math.abs(afterArrow.heard.from - (beforeArrow.value - 5)) <= 1.5, `arrow left should go back 5 s from ${beforeArrow.value}, it went to ${afterArrow.heard.from}`);

  // ---- drag back to 0:05: nothing can be known there yet
  await drag(5);
  const at5 = await until("the jump to 0:05", (l) => l.heard.from <= 6 && l.heard.results && l.replayAt != null && l.replayAt <= 9, 8);
  await wait(700);
  const at5b = await look();
  await shoot("4-dragged-to-0-05");
  console.log(`dragged to 0:05: first results ${at5.heard.results?.status}, first map ${at5b.heard.map?.status}; screen: "${at5b.digits}" ${at5b.lit}, slider ${at5b.atText}`);
  need(at5.heard.results?.status === "warming_up", `at 0:05 the first seconds are still being collected: ${JSON.stringify(at5.heard.results)}`);
  // (With skin regions the server shows a best guess from the first seconds on; what must not be there is the settled reading of 1:20.)
  need(["collecting", "best guess"].includes(at5b.lit) && !at5b.old, `at 0:05 there is at most a best guess (not the reading of 1:20 kept): "${at5b.digits}" ${at5b.lit} old=${at5b.old}`);
  need(at5b.heard.map?.status !== "ok", `at 0:05 there can be no map yet: ${JSON.stringify(at5b.heard.map)}`);

  // ---- to 1:35 and let it run out; then the slider still works
  await drag(95);
  const ended = await until("the end of the recording", (l) => l.source === "REPLAY END", 20);
  await shoot("5-ran-out");
  console.log(`ran out: source window "${ended.source}", slider ${ended.atText} of ${ended.end}, off: ${ended.disabled}`);
  need(!ended.disabled && ended.atText === ended.end, `after the end the slider should stay on, at the end: ${ended.atText}, off: ${ended.disabled}`);
  await drag(50);
  const again = await until("the replay from 0:50", (l) => l.heard.from >= 49 && l.heard.from <= 51 && l.replayAt >= 50 && /^\d+$/.test(l.digits), 8);
  await shoot("6-after-the-end-to-0-50");
  console.log(`after the end, dragged to 0:50: "${again.source}", screen ${again.digits} ${again.lit}`);
  need(/^REPLAY 0:5\d$/.test(again.source ?? "") && Math.abs(Number(again.digits) - BPM) <= 2, `from 0:50 the replay should run again with a reading: "${again.source}" "${again.digits}"`);

  // ---- nothing moved
  const rects1 = (await look()).rects.join(" | ");
  need(rects0 === rects1, `parts of the screen moved:\n${rects0}\n${rects1}`);
  console.log("nothing moved between the first look and the last:", rects0 === rects1);
  if (page.errors.length) problems.push("page errors:\n" + page.errors.join("\n"));
  else console.log("no page errors");
  page.close();
  if (problems.length) {
    console.log("PROBLEMS:\n- " + problems.join("\n- "));
    process.exitCode = 1;
  }
  console.log(problems.length ? "FAILED" : `PASSED (pictures in ${outDir})`);
} finally {
  killTree(sim);
  killTree(page?.child);
  killTree(server?.child);
  await wait(600);
  rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
}
