// How small a face does the REAL face mesh find, in the whole picture and with the search for a
// far face (web/phone/farface.js)? And do the points land where they should?
//
//   node experiments/far_face.mjs <chrome.exe or msedge.exe> <a sharp picture of one face, .jpg or .png>
//
// A picture of a face is shrunk to a given width and laid on a grey, slightly noisy 720 x 1280
// "camera picture" (or 1080 x 1920: second table). The page's own modules do the rest, in
// headless Chrome with the page's own model: MeshFeed gives the mesh the whole picture or a
// cut-out, FaceSearch decides which. Compared with the points found on the face at full size.
//
// Not the same as a far face through a lens (that is softer, and noisier), so the sizes here
// are the best case. No picture of a face is kept in the repository: bring your own (MediaPipe's
// sample: https://storage.googleapis.com/mediapipe-assets/portrait.jpg).
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createServer as createTcp } from "node:net";
import { tmpdir } from "node:os";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = fileURLToPath(new URL("..", import.meta.url));
const [browser, picture, otherPage] = process.argv.slice(2).filter((a) => !a.startsWith("--"));
if (!browser || !picture) {
  console.error("usage: node experiments/far_face.mjs <browser.exe> <picture of a face>");
  process.exit(2);
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const PAGE = `<!doctype html><meta charset="utf-8"><title>far face</title><script type="module">
import { createTracker } from "/phone/tracker.js";
import { MeshFeed } from "/phone/meshfeed.js";
import { FaceSearch, faceBox } from "/phone/farface.js";

const img = new Image();
img.src = "/__far/face";
await img.decode();
const tracker = await createTracker();
let ts = 0;

function canvas(w, h) { const c = document.createElement("canvas"); c.width = w; c.height = h; return c; }

// The face at full size: where its points are in the picture of it (the yardstick).
const full = canvas(img.naturalWidth, img.naturalHeight);
full.getContext("2d").drawImage(img, 0, 0);
let ref = null;
for (let i = 0; i < 5; i++) ref = tracker.landmarker.detectForVideo(full, (ts += 33)).faceLandmarks?.[0] ?? ref;
if (!ref) throw new Error("no face found in the picture at full size");
const refBox = faceBox(ref, full.width, full.height);

// The picture shrunk in halves (so it stays smooth), then to the size asked.
function shrunk(scale) {
  let src = full, w = full.width, h = full.height;
  while (scale < 0.5) {
    const half = canvas(Math.max(1, w >> 1), Math.max(1, h >> 1));
    const c = half.getContext("2d"); c.imageSmoothingQuality = "high"; c.drawImage(src, 0, 0, half.width, half.height);
    src = half; scale *= w / half.width / 1; w = half.width; h = half.height;
  }
  return { src, scale };
}

/** A camera picture of W x H with the face faceW pixels wide, its middle at (cx, cy). Returns the canvas and where the points should be. */
function scene(W, H, faceW, cx, cy, seed = 1) {
  const c = canvas(W, H);
  const g = c.getContext("2d", { willReadFrequently: true });
  // Grey, with a little noise, so the background is not perfectly flat.
  const data = g.createImageData(W, H);
  let s = seed;
  for (let i = 0; i < data.data.length; i += 4) {
    s = (s * 1664525 + 1013904223) >>> 0;
    const v = 118 + (s >>> 28);
    data.data[i] = data.data[i + 1] = data.data[i + 2] = v; data.data[i + 3] = 255;
  }
  g.putImageData(data, 0, 0);
  const total = faceW / refBox.width; // full-size pixels -> scene pixels
  const { src, scale } = shrunk(total);
  const k = total * (full.width / src.width); // src pixels -> scene pixels
  const x0 = cx - refBox.cx * total, y0 = cy - refBox.cy * total;
  g.imageSmoothingQuality = "high";
  g.drawImage(src, x0, y0, src.width * k, src.height * k);
  const should = ref.map((p) => [x0 + p.x * full.width * total, y0 + p.y * full.height * total]);
  return { c, should };
}

const blank = canvas(720, 1280);
blank.getContext("2d").fillRect(0, 0, 720, 1280);
/** Make the mesh forget the face it was following (it follows from frame to frame). */
function forget() { for (let i = 0; i < 6; i++) tracker.landmarker.detectForVideo(blank, (ts += 33)); }

/** Middle distance, in pixels, between the points found and where they should be. */
function off(face, should, W, H) {
  const d = face.map((p, i) => Math.hypot(p.x * W - should[i][0], p.y * H - should[i][1])).sort((a, b) => a - b);
  return d[d.length >> 1];
}

function tryOne(W, H, faceW, cx, cy, frames = 36, spot = null) {
  const { c, should } = scene(W, H, faceW, cx, cy);
  const feed = new MeshFeed({ tracker, video: c, frameCanvas: c });
  // (a) the whole picture only, as before
  forget();
  let whole = 0, wholeOff = null;
  for (let i = 0; i < 12; i++) {
    const face = feed.detect("video", W, H, (ts += 33), null).faceLandmarks?.[0];
    if (face) { whole++; wholeOff = off(face, should, W, H); }
  }
  // (b) with the search
  forget();
  const search = new FaceSearch();
  search.window(W, H);
  if (spot) search.aimTo(spot);
  let found = 0, first = null, where = null, err = null, ms = 0;
  for (let i = 0; i < frames; i++) {
    const win = search.window(W, H);
    const t = performance.now();
    const face = feed.detect("video", W, H, (ts += 33), win).faceLandmarks?.[0] ?? null;
    ms += performance.now() - t;
    search.saw(face);
    if (face) { found++; first ??= i; where = win ? win.side : 0; err = off(face, should, W, H); }
  }
  return { W, faceW, share: Math.round((1000 * faceW) / W) / 10, whole, wholeOff, found, frames, first, where, err, msEach: ms / frames };
}

/** A face found in a cut-out that then drifts sideways: how many frames go missing when the cut-out is laid afresh? */
function drift(W, H, faceW, pxPerFrame, frames = 150) {
  forget();
  const search = new FaceSearch();
  let lostAfterFound = 0, seen = false, moves = 0, last = undefined, worst = 0;
  for (let i = 0; i < frames; i++) {
    const { c, should } = scene(W, H, faceW, W / 2 + Math.max(0, i - 30) * pxPerFrame, H / 2);
    const feed = new MeshFeed({ tracker, video: c, frameCanvas: c });
    const win = search.window(W, H);
    if (seen && last !== undefined && JSON.stringify(win) !== last) moves++;
    last = JSON.stringify(win);
    const face = feed.detect("video", W, H, (ts += 33), win).faceLandmarks?.[0] ?? null;
    search.saw(face);
    if (face) { seen = true; worst = Math.max(worst, off(face, should, W, H)); } else if (seen) lostAfterFound++;
  }
  return { faceW, pxPerFrame, lostAfterFound, moves, worst };
}

const out = { delegate: tracker.delegate, picture: [full.width, full.height], faceInPicture: Math.round(refBox.width), rows: [], rows1080: [], offCentre: [], drift: [] };
for (const f of [200, 160, 130, 112, 84, 60, 40, 26, 20, 16, 13, 10, 8]) out.rows.push(tryOne(720, 1280, f, 360, 640));
for (const f of [400, 200, 126, 84, 40, 20, 13, 10]) out.rows1080.push(tryOne(2160, 3840, f, 1080, 1920));
// Not in the middle: found by the sweep, without aiming (up to 240 frames = 8 s given).
out.offCentre.push({ at: "100 px right of the middle", ...tryOne(720, 1280, 60, 460, 700, 240) });
out.offCentre.push({ at: "near the top", ...tryOne(720, 1280, 60, 360, 200, 240) });
out.offCentre.push({ at: "low on the left", ...tryOne(720, 1280, 30, 150, 1000, 240) });
out.offCentre.push({ at: "top right corner", ...tryOne(720, 1280, 24, 660, 60, 240) });
out.offCentre.push({ at: "low on the left, too small for the sweep", ...tryOne(720, 1280, 12, 150, 1000, 240) });
out.offCentre.push({ at: "the same, pointed at (a tap 10 px off)", ...tryOne(720, 1280, 12, 150, 1000, 60, { x: 160, y: 990 }) });
out.drift.push(drift(720, 1280, 60, 1));
out.drift.push(drift(720, 1280, 60, 3));
window.__result = out;
</script>`;

const TYPES = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".json": "application/json", ".wasm": "application/wasm",
  ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png" };
const server = createServer(async (req, res) => {
  let path = decodeURIComponent(new URL(req.url, "http://x").pathname);
  try {
    if (path === "/__far/") {
      res.writeHead(200, { "content-type": "text/html" });
      return res.end(otherPage ? await readFile(otherPage) : PAGE); // (another page of trials: prints its window.__result as JSON)
    }
    const file = path === "/__far/face" ? picture : path.startsWith("/shared/") ? join(REPO, normalize(path)) : join(REPO, "web", normalize(path));
    const body = await readFile(file);
    res.writeHead(200, { "content-type": TYPES[extname(file).toLowerCase()] ?? "application/octet-stream", "cache-control": "no-store" });
    res.end(body);
  } catch {
    res.writeHead(404);
    res.end("not found");
  }
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const port = server.address().port;
const debugPort = await new Promise((resolve) => {
  const s = createTcp();
  s.listen(0, "127.0.0.1", () => { const { port: p } = s.address(); s.close(() => resolve(p)); });
});
const profile = mkdtempSync(join(tmpdir(), "pulsescape-far-"));
const chrome = spawn(browser, ["--headless=new", "--no-first-run", `--user-data-dir=${profile}`, `--remote-debugging-port=${debugPort}`,
  "--enable-unsafe-swiftshader", "about:blank"], { stdio: "ignore" });
let code = 0;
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
  const problems = [];
  ws.onmessage = (m) => {
    const msg = JSON.parse(m.data);
    if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
    if (msg.method === "Runtime.exceptionThrown") problems.push(msg.params.exceptionDetails.exception?.description ?? msg.params.exceptionDetails.text);
  };
  const send = (method, params = {}) => new Promise((r) => { const n = ++id; pending.set(n, r); ws.send(JSON.stringify({ id: n, method, params })); });
  await send("Runtime.enable");
  await send("Page.enable");
  await send("Page.navigate", { url: `http://127.0.0.1:${port}/__far/` });
  let result = null;
  for (let i = 0; i < 1200 && !result && !problems.length; i++) {
    await wait(500);
    result = (await send("Runtime.evaluate", { expression: "window.__result ?? null", returnByValue: true })).result?.result?.value;
  }
  if (!result) throw new Error(problems.join("\n") || "no result in time");
  if (otherPage || process.argv.includes("--json")) console.log(JSON.stringify(result));
  else {
    const n = (v, d = 1) => (v == null ? "   -" : v.toFixed(d).padStart(4));
    console.log(`model on the ${result.delegate}; the face is ${result.faceInPicture} px wide in the picture given (${result.picture.join(" x ")})`);
    const table = (rows, title) => {
      console.log(`\n${title}\n face px  % of width | whole picture only: found of 12, points off by px | with the search: found of the frames given, first at frame, in cut-out of, points off by px, ms a frame`);
      for (const r of rows) {
        console.log(`${String(r.faceW).padStart(8)} ${String(r.share).padStart(10)}% | ${String(r.whole).padStart(12)} ${n(r.wholeOff)} | ${(r.found + "/" + r.frames).padStart(8)} ${String(r.first ?? "-").padStart(6)} ${String(r.where == null ? "-" : r.where || "whole").padStart(7)} ${n(r.err)} ${n(r.msEach)}${r.at ? "   " + r.at : ""}`);
      }
    };
    table(result.rows, "720 x 1280, face in the middle");
    table(result.rows1080, "2160 x 3840, face in the middle");
    table(result.offCentre, "720 x 1280, face elsewhere");
    console.log("\na face in a cut-out drifting sideways (150 frames):");
    for (const d of result.drift) console.log(`  ${d.faceW} px wide, ${d.pxPerFrame} px a frame: cut-out laid afresh ${d.moves} times, ${d.lostAfterFound} frames without a face, points off by at most ${d.worst.toFixed(1)} px`);
  }
} catch (err) {
  console.error(String(err.stack ?? err));
  code = 1;
} finally {
  chrome.kill();
  server.close();
  await wait(300);
  try { rmSync(profile, { recursive: true, force: true }); } catch {}
}
process.exit(code);
