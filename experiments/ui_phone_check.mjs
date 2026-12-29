// The phone page in the new look (/phone/next.html), opened in a
// headless browser the size of an iPhone, with a stand-in camera. It checks what can be checked
// without the iPhone: the page starts, the panel's parts are where they were from the first moment
// to the last (before Start, while running, with the Camera sheet open), the numeral, flags and
// note follow the page's state, and nothing errors. It keeps pictures to look at.
//
//   node experiments/ui_phone_check.mjs <chrome.exe> [folder for pictures] [a picture of one face, .jpg]
//
// Without a picture the browser's own test pattern is the camera (no face: the far-face search
// shows). With one (for example MediaPipe's sample portrait) the camera shows that still face:
// it is found and its dimension line is drawn; a still picture has no pulse, so no rate is
// expected. A spare server on a free port with throwaway folders: nothing of yours is touched,
// and what the page "records" there is deleted afterwards.
//
// What this cannot show, and the iPhone must: 30 frames a second and the ms a frame as before
// (`pulsescape timing`), the real cameras, and working without the PC.
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REPO, filmOf, killTree, openBrowser, spareServer, wait } from "./ui_check_lib.mjs";

const [browser, outDir = join(REPO, "experiments", "scratch", "ui_phone_check"), picture = ""] = process.argv.slice(2);
if (!browser) {
  console.error("usage: node experiments/ui_phone_check.mjs <chrome.exe> [folder for pictures] [a picture of one face, .jpg]");
  process.exit(2);
}
const work = mkdtempSync(join(tmpdir(), "pulsescape-phone-look-"));
mkdirSync(outDir, { recursive: true });
let server = null, chrome = null;
const failures = [];
const expect = (ok, what) => { console.log(`${ok ? "ok  " : "FAIL"} ${what}`); if (!ok) failures.push(what); };
try {
  const spare = await spareServer(work);
  server = spare.child;
  const { port } = spare;
  const camera = ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"];
  if (picture) {
    const film = join(work, "face.y4m");
    await filmOf(browser, picture, film, join(work, "profile-film"));
    camera.push(`--use-file-for-fake-video-capture=${film}`);
  }
  const page = await openBrowser(browser, camera, join(work, "profile"));
  chrome = page.child;
  const { send, evaluate, errors } = page;
  const shoot = (name) => page.shoot(join(outDir, `${name}.png`));
  const until = async (what, expression, seconds = 30) => {
    for (let i = 0; i < seconds * 4; i++) { if (await evaluate(expression)) return true; await wait(250); }
    console.log(`TIMED OUT waiting for ${what}`);
    return false;
  };
  // Where the panel's parts are: they must be in the same place in every state.
  const RECTS = `JSON.stringify(["#panel", "#note", "#flags", "#controls", "#camera-key", "#steady", "#plate", "#picture"].map((s) => { const r = document.querySelector(s).getBoundingClientRect(); return s + " " + [r.x, r.y, r.width, r.height].map((v) => Math.round(v * 10) / 10).join(","); }))`;
  const LOOK = `JSON.stringify({
    idle: document.body.classList.contains("idle"),
    note: document.querySelector("#note .value").textContent,
    flags: [...document.querySelectorAll("#flags .flag")].map((f) => (f.dataset.down === "1" ? f.querySelector(".down span").textContent : null)),
    lit: document.querySelector("#ladder .on")?.textContent ?? null,
    digits: document.querySelector("#numeral .upper")?.textContent ?? null,
    start: !document.getElementById("start").hidden, stop: !document.getElementById("stop").hidden,
    marks: document.getElementById("marks").innerHTML.replace(/\\s+/g, " ").slice(0, 200),
    steady: document.getElementById("steady-word").textContent,
    stage: (() => { const r = document.getElementById("stage").getBoundingClientRect(); return [Math.round(r.width), Math.round(r.height)]; })(),
    fps: document.getElementById("st-fps").textContent, ms: document.getElementById("st-proc").textContent, link: document.getElementById("st-link").textContent,
    rec: document.getElementById("st-rec").textContent, offline: document.getElementById("st-offline").textContent,
  })`;

  await send("Page.enable");
  await send("Runtime.enable");
  await send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await send("Page.navigate", { url: `https://localhost:${port}/phone/next.html` });
  expect(await until("the page", "document.documentElement.dataset.ready === '1'"), "the page opens");
  await wait(800);
  const before = JSON.parse(await evaluate(LOOK));
  const rects0 = await evaluate(RECTS);
  await shoot("1-before-start");
  expect(before.idle && before.start && !before.stop, "before Start: the START key, no numeral yet");
  expect(/Tap Start/.test(before.note), `before Start the note says what to do ("${before.note}")`);
  expect(before.flags.every((f) => f === null), "before Start every flag window is empty");

  await evaluate(`document.getElementById("start").click(); 1`);
  expect(await until("the camera to run", `!document.body.classList.contains("idle")`, 60), "Start: the camera runs and the numeral's place is taken");
  const rects1 = await evaluate(RECTS);
  await wait(12000);
  const running = JSON.parse(await evaluate(LOOK));
  console.log("running:", JSON.stringify(running));
  await shoot("2-running");
  expect(running.stop && !running.start, "while running: STOP in START's place");
  expect(Number(running.fps) > 5, `frames are being processed (${running.fps} a second here; the iPhone's rate is for the iPhone to show)`);
  expect(running.link === "open" && /PC/.test(running.rec), `the frames go to the PC (link ${running.link}, recording "${running.rec}")`);
  expect(running.stage[0] <= 390 && running.stage[1] <= 521, `the picture fits above the panel (${running.stage.join(" x ")})`);
  if (picture) {
    expect(/ px</.test(running.marks) && /class="line"/.test(running.marks), "a face: a dimension line with its width in pixels, under it");
    expect(running.flags[1] === null || running.flags[1] === "SHAKY", `the face window has no "no face" flag (${running.flags[1]})`);
    expect(running.steady !== "", `the wander window says how steady (${running.steady})`);
  } else {
    expect(running.flags[1] === "SEARCHING", `no face in the test pattern: the face window says SEARCHING (${running.flags[1]})`);
    expect(/class="frame"/.test(running.marks), "and a thin frame shows where the search is looking");
    expect(running.digits === "" || running.lit === "collecting" || running.lit === null, "no rate is shown without a face");
  }
  const rects2 = await evaluate(RECTS);

  // the Camera sheet: over the picture; the panel stays
  await evaluate(`document.getElementById("camera-key").click(); 1`);
  await wait(500);
  await shoot("3-camera-sheet");
  const sheet = JSON.parse(await evaluate(`JSON.stringify({ open: !document.getElementById("sheet").hidden,
    cameras: document.getElementById("camera-select").options.length, controls: document.getElementById("camera-controls").children.length,
    summary: document.getElementById("camera-summary").textContent })`));
  expect(sheet.open && sheet.cameras >= 2, `CAMERA opens the sheet with the cameras to choose from (${sheet.cameras}; "${sheet.summary}")`);
  await evaluate(`(() => { document.getElementById("distance").value = "85"; document.getElementById("distance").dispatchEvent(new Event("input")); document.getElementById("builder-key").click(); return 1; })()`);
  await wait(400);
  await evaluate(`document.getElementById("sheet").scrollTop = 100000; 1`);
  await wait(300);
  await shoot("4-builder-numbers");
  const rects3 = await evaluate(RECTS);
  await evaluate(`document.getElementById("sheet-done").click(); 1`);
  await wait(1500);
  await shoot("5-with-a-distance-entered");
  if (picture) expect(/85 m, entered/.test(await evaluate(`document.getElementById("marks").innerHTML`)), "a distance typed in is shown as entered, under the face");
  expect(rects0 === rects1 && rects1 === rects2 && rects2 === rects3, "the panel's parts did not move: before Start, starting, running, sheet open");
  if (!(rects0 === rects1 && rects1 === rects2 && rects2 === rects3)) console.log([rects0, rects1, rects2, rects3].join("\n"));

  // Stop: the page starts afresh
  await evaluate(`document.getElementById("stop").click(); 1`);
  await wait(2500);
  expect(await until("the page again", "document.documentElement.dataset.ready === '1' && document.body.classList.contains('idle')", 20), "STOP ends the session: the page is as before Start");
  expect(errors.length === 0, `no errors on the page${errors.length ? ":\n" + errors.join("\n") : ""}`);
  page.close();
  console.log(failures.length ? `FAILED (${failures.length})` : `PASSED (pictures in ${outDir})`);
  process.exitCode = failures.length ? 1 : 0;
} finally {
  killTree(chrome);
  killTree(server);
  await wait(600);
  rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
}
