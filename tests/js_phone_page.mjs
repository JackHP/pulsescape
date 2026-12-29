// Opens the real phone page in headless Chrome/Edge with a fake camera that
// reports the capabilities of a REAL iPHONE, taps Start, and prints what
// the page did as JSON (for tests/test_phone_page.py).
//
// Why: the page builds its Camera panel from whatever the camera says about
// itself, and real cameras say odd things (the iPhone's front camera gives
// its focus distance as {min: 0.2} with no max, which once stopped the page
// from starting). Chrome's own fake camera is too well-behaved
// to catch that, so its answers are replaced by the iPhone's.
//
// No PC server is involved (so nothing is recorded): the page's files are
// served by this script. In place of the link to the PC the page gets a
// stand-in that opens, never answers, and notes what the page sends: so the
// test can see the messages a recording would hold (report.sent).
//
// usage: node js_phone_page.mjs <browser.exe> <capabilities.json> [page options, e.g. "?tour=3"] [break-tracker | kept]
// With ?tour in the options, the script also waits for the page's automatic run through its
// modes to finish and reports what it did (report.tour).
// With "break-tracker" as the last argument, the face-tracking files are missing the first time
// Start is tapped (so starting fails AFTER the camera has been opened) and there the second
// time: the script reports what was left running after the failure (report.failedStart) and
// taps Start again.
// With "kept" as the last argument (and "?keep=1" as the options) the session is kept in the
// browser's own storage (web/phone/keep.js). The script then opens the page afresh, as on a later
// visit without the PC, then with it (the page then sends by itself), and plays the PC's part itself: it notes the chunks it is sent
// (report.kept.chunks, for the test to put through the PC's real intake) and answers as the PC would.
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createServer as createTcp } from "node:net";
import { tmpdir } from "node:os";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = fileURLToPath(new URL("..", import.meta.url));
const [browser, capsFile, pageOptions = "", breakWhat = ""] = process.argv.slice(2);
let trackerBroken = breakWhat === "break-tracker";
const camera = JSON.parse(readFileSync(capsFile, "utf8")); // { capabilities, settings }
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// --- the page's files: / -> web/, /shared -> shared/ ---------------------------------------
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".json": "application/json",
  ".wasm": "application/wasm", ".obj": "text/plain" };
const keptChunks = []; // what "Send to the PC" sent: [session, number, base64]
let keptFinish = null;
let pcInReach = false; // does the stand-in PC answer the page's "are you there?"
const server = createServer(async (req, res) => {
  let path = decodeURIComponent(new URL(req.url, "http://x").pathname);
  if (path === "/api/kept" && pcInReach) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ takes: true }));
    return;
  }
  const kept = req.method === "POST" && path.match(/^\/api\/kept\/([^/]+)\/([^/]+)$/);
  if (kept) {
    const parts = [];
    for await (const part of req) parts.push(part);
    const body = Buffer.concat(parts);
    let answer;
    if (kept[2] === "finish") {
      keptFinish = { session: kept[1], ...JSON.parse(body.toString("utf8")) };
      answer = { recording: "made-by-the-test", frames: keptFinish.frames };
    } else {
      keptChunks.push([kept[1], Number(kept[2]), body.toString("base64")]);
      answer = { next: Number(kept[2]) + 1 };
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(answer));
    return;
  }
  if (path.endsWith("/")) path += "index.html";
  const file = path.startsWith("/shared/") ? join(REPO, normalize(path)) : join(REPO, "web", normalize(path));
  try {
    if (trackerBroken && path.startsWith("/vendor/mediapipe/")) throw new Error("not there (on purpose)");
    const body = await readFile(file);
    res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream", "cache-control": "no-store" });
    res.end(body);
  } catch {
    res.writeHead(404);
    res.end("not found");
  }
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const pagePort = server.address().port;
const freePort = () => new Promise((resolve) => {
  const s = createTcp();
  s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); });
});
const debugPort = await freePort();

// --- the browser -------------------------------------------------------------------------
const profile = mkdtempSync(join(tmpdir(), "pulsescape-page-"));
const chrome = spawn(browser, [
  "--headless=new", "--no-first-run", `--user-data-dir=${profile}`, `--remote-debugging-port=${debugPort}`,
  "--enable-unsafe-swiftshader", "--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", "about:blank",
], { stdio: "ignore" });

const report = { problems: [] };
try {
  let target = null;
  for (let i = 0; i < 100 && !target; i++) {
    try { target = (await (await fetch(`http://127.0.0.1:${debugPort}/json`)).json()).find((t) => t.type === "page"); } catch {}
    if (!target) await wait(100);
  }
  if (!target) throw new Error("the browser didn't start");
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r) => (ws.onopen = r));
  let id = 0;
  const pending = new Map();
  ws.onmessage = (m) => {
    const msg = JSON.parse(m.data);
    if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
    if (msg.method === "Runtime.exceptionThrown") {
      report.problems.push(msg.params.exceptionDetails.exception?.description ?? msg.params.exceptionDetails.text);
    }
  };
  const send = (method, params = {}) => new Promise((r) => { const n = ++id; pending.set(n, r); ws.send(JSON.stringify({ id: n, method, params })); });
  const evaluate = async (expression) => (await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true })).result?.result?.value;
  await send("Runtime.enable");
  await send("Page.enable");
  // The camera answers like the iPhone did.
  await send("Page.addScriptToEvaluateOnNewDocument", { source: `
    const camera = ${JSON.stringify(camera)};
    MediaStreamTrack.prototype.getCapabilities = function () { return structuredClone(camera.capabilities); };
    const realSettings = MediaStreamTrack.prototype.getSettings;
    MediaStreamTrack.prototype.getSettings = function () {
      const real = realSettings.call(this);
      return { ...camera.settings, width: real.width, height: real.height, frameRate: real.frameRate, deviceId: real.deviceId };
    };
    // Every camera stream the page opens, to see afterwards whether it was switched off again.
    window.__streams = [];
    const realGetUserMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async (constraints) => {
      const stream = await realGetUserMedia(constraints);
      window.__streams.push(stream);
      return stream;
    };
    // The link to the PC: opens, swallows what is sent, keeps the control messages.
    window.__sent = { control: [], frames: 0 };
    window.__links = [];
    window.WebSocket = class {
      static OPEN = 1;
      constructor(url) {
        this.url = url; this.readyState = 0; this.bufferedAmount = 0;
        window.__links.push(this);
        setTimeout(() => { if (this.readyState === 0) { this.readyState = 1; this.onopen?.(); } }, 0);
      }
      send(data) {
        if (typeof data === "string") window.__sent.control.push(JSON.parse(data));
        else window.__sent.frames++;
      }
      close() { this.readyState = 3; this.onclose?.(); }
    };` });
  await send("Page.navigate", { url: `http://127.0.0.1:${pagePort}/phone/${pageOptions}` });
  await wait(1000);
  const state = async () => JSON.parse(await evaluate(`JSON.stringify({
    message: document.getElementById("message").textContent,
    messageIsError: document.getElementById("message").className === "bad",
    panelHidden: document.getElementById("camera-panel").hidden,
    cameras: [...document.getElementById("camera-select").options].map((o) => o.textContent),
    controls: [...document.querySelectorAll("#camera-controls .row")].map((row) => {
      const input = row.querySelector("input, select");
      return { label: row.querySelector("span").textContent, type: input ? input.type : "text",
               value: input ? input.value : null, min: input?.min ?? null, max: input?.max ?? null,
               text: row.querySelector("output")?.textContent ?? null };
    }),
    said: document.getElementById("camera-said").textContent,
    fps: document.getElementById("st-fps").textContent,
    pulseButtonDisabled: document.getElementById("toggle-pulse").disabled,
    motion: document.getElementById("st-motion").textContent,
    aimHidden: document.getElementById("aim").hidden,
    aimText: document.getElementById("aim-text").textContent,
    aimEstimate: document.getElementById("aim-estimate").textContent,
    // The picture on screen must be the measured copy of the frame, filling the box, with the outlines over it.
    layers: [...document.getElementById("stage").children].map((el) => el.id),
    stage: (({ width, height }) => [Math.round(width), Math.round(height)])(document.getElementById("stage").getBoundingClientRect()),
    frameBox: (({ width, height }) => [Math.round(width), Math.round(height)])(document.getElementById("frame").getBoundingClientRect()),
    overlayBox: (({ width, height }) => [Math.round(width), Math.round(height)])(document.getElementById("overlay").getBoundingClientRect()),
    frameSize: [document.getElementById("frame").width, document.getElementById("frame").height],
    videoSize: [document.getElementById("video").videoWidth, document.getElementById("video").videoHeight],
    framePixel: [...document.getElementById("frame").getContext("2d").getImageData(document.getElementById("frame").width >> 1, document.getElementById("frame").height >> 1, 1, 1).data],
  })`));
  const tapStart = async () => {
    await evaluate(`document.getElementById("start").click()`);
    for (let i = 0; i < 120; i++) { // loading the face model can take a while
      await wait(500);
      if (/^Running|Couldn't/.test((await state()).message)) break;
    }
  };
  await tapStart();
  if (trackerBroken) {
    // Starting failed with the camera already open. What is still running?
    await wait(1500); // (long enough for a link left open to try again)
    report.failedStart = { ...(await state()), ...JSON.parse(await evaluate(`JSON.stringify({
      streams: window.__streams.length,
      liveTracks: window.__streams.flatMap((s) => s.getTracks()).filter((t) => t.readyState === "live").length,
      videoHasCamera: document.getElementById("video").srcObject !== null,
      links: window.__links.length,
      openLinks: window.__links.filter((l) => l.readyState === 1).length,
      startButton: [document.getElementById("start").hidden, document.getElementById("start").disabled],
      link: document.getElementById("st-link").textContent,
    })`)) };
    trackerBroken = false; // the files are back: a second tap must work
    await tapStart();
    report.secondStart = JSON.parse(await evaluate(`JSON.stringify({
      streams: window.__streams.length,
      liveTracks: window.__streams.flatMap((s) => s.getTracks()).filter((t) => t.readyState === "live").length,
      openLinks: window.__links.filter((l) => l.readyState === 1).length,
    })`));
  }
  // Let some frames through. The frame rate on screen is refreshed once a second; on a busy PC
  // (other jobs running) the first seconds can be slow, so wait until frames really flow.
  await wait(2500);
  for (let i = 0; i < 40 && !(Number((await state()).fps) > 5); i++) await wait(500);
  report.started = await state();
  // Drag the zoom to 2 and let go.
  report.zoomAsked = await evaluate(`(() => {
    const input = [...document.querySelectorAll("#camera-controls .row")].find((r) => r.querySelector("span").textContent === "Zoom")?.querySelector("input");
    if (!input) return false;
    input.value = "2"; input.dispatchEvent(new Event("input")); input.dispatchEvent(new Event("change"));
    return true;
  })()`);
  await wait(1500);
  report.afterZoom = await state();
  if (!pageOptions.includes("tour")) {
    // A tap on the picture says where the face is (web/phone/farface.js): a quarter in from the left as
    // shown, halfway down. Then "Look everywhere".
    const farNote = () => evaluate(`document.getElementById("far-note").hidden`);
    report.tap = { noteBefore: await farNote() };
    report.tap.mirrored = await evaluate(`(() => {
      const stage = document.getElementById("stage");
      const box = document.getElementById("overlay").getBoundingClientRect();
      stage.dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: box.left + box.width * 0.25, clientY: box.top + box.height * 0.5 }));
      return !stage.classList.contains("unmirrored");
    })()`);
    await wait(700);
    report.tap.noteAfter = await farNote();
    await evaluate(`document.getElementById("far-everywhere").click()`);
    report.tap.noteAfterEverywhere = await farNote();
    await wait(300);
  }
  if (pageOptions.includes("tour")) {
    // The automatic run: note every line it shows, until it says it has finished.
    const lines = [];
    const tourLine = () => evaluate(`document.getElementById("tour-status").hidden ? null : document.getElementById("tour-status").textContent`);
    for (let i = 0; i < 240; i++) {
      const line = await tourLine();
      if (line !== lines[lines.length - 1]) lines.push(line);
      if (/finished/.test(line ?? "")) break;
      await wait(250);
    }
    await wait(1200); // one more report after the end
    report.tour = { lines, after: await state(), dotsButton: await evaluate(`document.getElementById("toggle-dots").textContent`),
      pulseButton: await evaluate(`document.getElementById("toggle-pulse").textContent`) };
  }
  if (breakWhat === "kept") {
    const text = (id) => evaluate(`document.getElementById("${id}").textContent`);
    const keptPanel = async () => JSON.parse(await evaluate(`JSON.stringify({
      hidden: document.getElementById("kept").hidden, text: document.getElementById("kept-text").textContent,
      sendHidden: document.getElementById("kept-send").hidden })`));
    await wait(3000); // a few chunks
    report.kept = { link: await text("st-link"), recording: await text("st-rec"), sentRow: await text("st-sent"),
      panelWhileMeasuring: await keptPanel(), links: await evaluate("window.__links.length") };
    // A later visit, still without the PC: the page opened afresh (the session above is now "an earlier one").
    await send("Page.navigate", { url: `http://127.0.0.1:${pagePort}/phone/` });
    await wait(1500);
    report.kept.onReturn = await keptPanel();
    report.kept.sentWithoutPc = keptChunks.length;
    // Then a visit with the PC in reach: nothing is tapped.
    pcInReach = true;
    await send("Page.navigate", { url: `http://127.0.0.1:${pagePort}/phone/` });
    for (let i = 0; i < 60 && !/^(Sent|Could not)/.test((await keptPanel()).text); i++) await wait(250);
    report.kept.afterSend = await keptPanel();
    report.kept.chunks = keptChunks;
    report.kept.finish = keptFinish;
    await send("Page.navigate", { url: `http://127.0.0.1:${pagePort}/phone/` });
    await wait(1500);
    report.kept.nextVisit = await keptPanel();
  }
  // What went to the PC: how many of each kind of message, and the newest reports of where
  // the phone's time went (per frame: loop_cost; the pulse maths: local_estimate).
  report.sent = JSON.parse(await evaluate(`JSON.stringify((() => {
    const kinds = {};
    for (const m of window.__sent.control) kinds[m.type] = (kinds[m.type] ?? 0) + 1;
    const last = (type) => window.__sent.control.filter((m) => m.type === type).pop() ?? null;
    const of = (type) => window.__sent.control.filter((m) => m.type === type);
    return { frames: window.__sent.frames, kinds, loopCost: last("loop_cost"), localEstimate: last("local_estimate"),
      tour: of("tour"), costs: of("loop_cost").map((m) => [m.step, m.view, m.maths]),
      costMeshes: of("loop_cost").map((m) => [m.step, m.mesh, m.frames, m.face_frames, m.ms.mesh]), hello: last("hello"),
      aims: of("mesh_aim"), costWindows: of("loop_cost").map((m) => m.window),
      estimates: of("local_estimate").map((m) => m.t_ms), costTimes: of("loop_cost").map((m) => [m.t_ms, m.step]) };
  })())`));
  await send("Browser.close").catch(() => {});
} catch (err) {
  report.problems.push(String(err?.stack ?? err));
} finally {
  chrome.kill();
  server.close();
  await wait(300);
  try { rmSync(profile, { recursive: true, force: true }); } catch {}
}
console.log(JSON.stringify(report));
process.exit(0);
