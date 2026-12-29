// Does "the pulse on a 3D scan of your face" work from end to end, with the real server, the
// real viewer page and the real face finder?
//
//   node experiments/scan_check.mjs <chrome.exe or msedge.exe> <a sharp picture of one face, .jpg> [folder for screenshots]
//
// No scan of a real head is needed: a stand-in is made from the picture (the finder's own
// points on it pushed out into a relief, the photo wrapped on, a slab behind, all turned any
// which way), written as a real .glb file and given to the viewer's own "Add a 3D scan"
// control. The page's own buttons do the rest; experiments/scan_check_page.js is the part that
// runs inside the page and checks the saved fit against the truth it built in.
//
// A real scan is harder than this stand-in (its own lighting, hair, holes), so this shows that
// the parts work together, not how well a real scan will be found. No picture of a face is kept
// in the repository: bring your own (MediaPipe's sample:
// https://storage.googleapis.com/mediapipe-assets/portrait.jpg). The scans folder used is a
// throwaway one (PULSESCAPE_SCANS_DIR), removed afterwards; the real scans/ is not touched.
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { connect, createServer as createTcp } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = fileURLToPath(new URL("..", import.meta.url));
// A fourth argument names another page with the same Shape controls: the new screen is
// "/ui/preview/viewer.html?demo=1&view=flush&phase=0".
const [browser, picture, shotsDir = join(REPO, "experiments", "scratch", "scan_check"), page = "/viewer/?fixture=1&view=flush&phase=0"] = process.argv.slice(2);
if (!browser || !picture) {
  console.error("usage: node experiments/scan_check.mjs <browser.exe> <picture of a face .jpg> [folder for screenshots]");
  process.exit(2);
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((resolve) => {
  const s = createTcp();
  s.listen(0, "127.0.0.1", () => {
    const { port } = s.address();
    s.close(() => resolve(port));
  });
});
const answers = (port) => new Promise((resolve) => {
  const s = connect(port, "127.0.0.1");
  s.once("connect", () => (s.destroy(), resolve(true)));
  s.once("error", () => resolve(false));
});
const killTree = (child) => child?.pid && spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });

const work = mkdtempSync(join(tmpdir(), "pulsescape-scan-check-"));
mkdirSync(shotsDir, { recursive: true });
let server = null, chrome = null, failed = null;
try {
  // ---- the real server, on a spare port, with a throwaway scans folder
  const port = await freePort();
  server = spawn(join(REPO, ".venv", "Scripts", "python.exe"), ["-m", "pulsescape", "serve", "--port", String(port)], {
    cwd: REPO, stdio: "ignore", env: { ...process.env, PULSESCAPE_SCANS_DIR: join(work, "scans") },
  });
  for (let i = 0; i < 150 && !(await answers(port)); i++) await wait(200);
  if (!(await answers(port))) throw new Error("the server did not start");

  // ---- a headless browser on the viewer's demo page (a known map, no phone needed), the beat held at its top
  const debugPort = await freePort();
  chrome = spawn(browser, ["--headless=new", "--no-first-run", `--user-data-dir=${join(work, "profile")}`, `--remote-debugging-port=${debugPort}`,
    "--enable-unsafe-swiftshader", "--ignore-certificate-errors", "--window-size=1300,1500", "about:blank"], { stdio: "ignore" });
  let target = null;
  for (let i = 0; i < 100 && !target; i++) {
    await wait(200);
    target = await fetch(`http://127.0.0.1:${debugPort}/json`).then((r) => r.json()).then((l) => l.find((t) => t.type === "page")).catch(() => null);
  }
  if (!target) throw new Error("the browser did not start");
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = () => reject(new Error("no link to the browser"));
  });
  let nextId = 1;
  const waiting = new Map();
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && waiting.has(msg.id)) {
      waiting.get(msg.id)(msg);
      waiting.delete(msg.id);
    } else if (msg.method === "Runtime.consoleAPICalled") {
      const text = msg.params.args.map((a) => a.value ?? a.description ?? "").join(" ");
      if (msg.params.type === "error" || text.startsWith("[scan_check]")) console.log(`  page: ${text}`);
    } else if (msg.method === "Runtime.exceptionThrown") {
      console.log(`  page error: ${msg.params.exceptionDetails?.exception?.description ?? msg.params.exceptionDetails?.text}`);
    }
  };
  const send = (method, params = {}) => new Promise((resolve) => {
    const id = nextId++;
    waiting.set(id, resolve);
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async (expression, awaitPromise = false) => {
    const r = await send("Runtime.evaluate", { expression, awaitPromise, returnByValue: true });
    if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description ?? r.result.exceptionDetails.text);
    return r.result?.result?.value;
  };
  const shots = [];
  async function shoot(label) {
    const clip = await evaluate(`(() => { const r = (document.getElementById("pulsemap") ?? document.getElementById("face")).getBoundingClientRect();
      return { x: r.left + scrollX, y: r.top + scrollY, width: r.width, height: r.height, scale: 1 }; })()`);
    const png = (await send("Page.captureScreenshot", { format: "png", clip, captureBeyondViewport: true })).result?.data;
    if (!png) return;
    const file = join(shotsDir, `${String(shots.length + 1).padStart(2, "0")}-${label}.png`);
    writeFileSync(file, Buffer.from(png, "base64"));
    shots.push(file);
  }
  await send("Runtime.enable");
  await send("Page.enable");
  await send("Page.navigate", { url: `https://localhost:${port}${page}` });
  await wait(2500);

  const portrait = `data:image/jpeg;base64,${(await readFile(picture)).toString("base64")}`;
  await evaluate(`window.__portrait = ${JSON.stringify(portrait)}; window.__shot = null; 1`);
  const pageCode = await readFile(join(REPO, "experiments", "scan_check_page.js"), "utf8");
  // While the page works through its steps, take a screenshot whenever it names one.
  let running = true;
  const watcher = (async () => {
    while (running) {
      const label = await evaluate("(() => { const s = window.__shot; window.__shot = null; return s; })()").catch(() => null);
      if (label) await shoot(label);
      await wait(120);
    }
  })();
  let result;
  try {
    result = JSON.parse(await evaluate(`(async () => {\n${pageCode}\n})()`, true));
  } finally {
    running = false;
    await watcher;
  }
  if (!result.failed) {
    await wait(500);
    await shoot("ready-pulse-on-the-face-top-of-beat");
    for (const view of ["strength", "symmetry", "confidence"]) {
      await evaluate(`document.querySelector('#views button[data-view="${view}"]').click(); 1`);
      await wait(400);
      await shoot(`ready-${view}`);
    }
    // The mask again, same view as the first: for comparing side by side.
    await evaluate(`(() => { document.querySelector('#views button[data-view="flush"]').click();
      const s = document.getElementById("shapesel"); s.value = ""; s.dispatchEvent(new Event("change")); return 1; })()`);
    await wait(500);
    await shoot("mask-pulse-on-the-face-top-of-beat");
  }
  console.log(JSON.stringify({ ...result, shots }, null, 2));

  // ---- the verdict
  const problems = [];
  if (result.failed) problems.push(result.failed);
  else {
    // The stand-in is in metres and its face 15 cm wide in the photo: the fit must bring it to cm, give or take the face's own shape.
    if (Math.abs(result.fit.scale / result.scaleShouldBe - 1) > 0.2) problems.push(`scale ${result.fit.scale}, should be near ${result.scaleShouldBe}`);
    if (result.faceOnDegreesOff > 12) problems.push(`not face-on: ${result.faceOnDegreesOff.toFixed(1)} degrees off`);
    if (result.keptAsFace < 0.85 * result.reliefPoints) problems.push(`only ${result.keptAsFace} of ${result.reliefPoints} face points kept`);
    if (result.slabPointsKept > 0) problems.push(`${result.slabPointsKept} points of the slab behind were kept as face`);
    // Regions are 1.3 cm squares and the finder's two opinions differ by a few mm: points near a border change sides.
    if (result.inTheirOwnRegion < 0.8 * result.measuredSkinPoints) problems.push(`only ${result.inTheirOwnRegion} of ${result.measuredSkinPoints} skin points in their own region`);
    const sound = (what, off, limit) => {
      if (!off) return problems.push(`${what}: no fit`);
      if (off.median > limit) problems.push(`${what}: mesh points off by ${off.median.toFixed(2)} cm (median), more than ${limit}`);
      if (Math.hypot(off.biasX, off.biasY) > 0.25) problems.push(`${what}: all mesh points shifted by ${Math.hypot(off.biasX, off.biasY).toFixed(2)} cm`);
      if (off.depthMedian > 0.5) problems.push(`${what}: depths off by ${off.depthMedian.toFixed(2)} cm`);
    };
    sound("found", result.meshPointsOffCm, 0.4);
    sound("from this view", result.fromThisView?.off, 0.4);
    sound("six clicks, then the finder", result.sixClicks?.off, 0.4);
    sound("six clicks alone", result.sixClicksAlone?.off, 1.0); // a generic face laid on: coarser
    if (result.sixClicksAlone?.method !== "clicked") problems.push("six clicks alone did not give a 'clicked' fit");
    if (!/no face|did not hold up/.test(result.fromBehind)) problems.push(`from behind: ${result.fromBehind}`);
    if (!/do not make a face/.test(result.swappedClicks)) problems.push(`left and right swapped in the clicks: ${result.swappedClicks}`);
    if (!(result.glb?.hasPhoto && result.glb?.hasUv)) problems.push("the .glb was read without its photo");
  }
  failed = problems.length ? problems.join("; ") : null;
  console.log(failed ? `FAILED: ${failed}` : "PASSED: the stand-in scan was received, found, cut, matched and saved by the page's own controls.");
  ws.close();
} catch (err) {
  failed = String(err?.stack ?? err);
  console.error(`FAILED: ${failed}`);
} finally {
  killTree(chrome);
  killTree(server);
  await wait(500);
  rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
}
process.exit(failed ? 1 : 0);
