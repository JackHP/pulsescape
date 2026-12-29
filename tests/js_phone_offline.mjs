// The phone's stored copy of the page (web/phone/sw.js), in headless Chrome/Edge, against a
// stand-in for the PC that can change its files, lose one of them, or go away altogether.
// Prints what happened as JSON (for tests/test_phone_offline.py).
//
// The question: is the stored copy always ONE whole version of the page? The story played:
//   1. the page is opened from the PC (version 1): a copy is stored;
//   2. opened again, nothing changed: the copy is left alone;
//   3. the PC's files change (version 2) but one file can't be fetched, and the page is opened:
//      the copy must stay version 1 entirely (it used to take the new files one by one);
//   4. the PC goes away, and the page is opened: it must come from the copy, all version 1;
//   5. the PC is back and whole (version 2), the page is opened: now the copy becomes version 2;
//   6. the PC goes away again: the page comes from the copy, all version 2.
//
// Only the page's loading is looked at; Start is never tapped (no camera involved).
//
// usage: node js_phone_offline.mjs <browser.exe>
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createServer as createTcp } from "node:net";
import { tmpdir } from "node:os";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = fileURLToPath(new URL("..", import.meta.url));
const [browser] = process.argv.slice(2);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// --- the stand-in PC ---------------------------------------------------------------------------
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".json": "application/json",
  ".wasm": "application/wasm" };
const pc = { version: 1, missing: null, gone: false, silent: false, gets: 0, heads: 0 };
const CHANGED = ["/phone/tour.js", "/phone/cost.js", "/engine/live.js"]; // the files that differ in version 2
const server = createServer(async (req, res) => {
  if (pc.gone) return void req.socket.destroy(); // the PC is off: no answer at all
  if (pc.silent) return; // out of the Wi-Fi's reach: the request just hangs, neither answered nor refused
  let path = decodeURIComponent(new URL(req.url, "http://x").pathname);
  if (path === pc.missing) return void req.socket.destroy();
  if (req.method === "HEAD") pc.heads++;
  else pc.gets++;
  const name = path;
  if (path.endsWith("/")) path += "index.html";
  const file = path.startsWith("/shared/") ? join(REPO, normalize(path)) : join(REPO, "web", normalize(path));
  try {
    let body = await readFile(file);
    if (CHANGED.includes(name)) body = Buffer.concat([body, Buffer.from(`\n// version ${pc.version}\n`)]);
    res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream", "cache-control": "no-store",
      etag: `"${createHash("md5").update(body).digest("hex")}"` }); // a fingerprint, as the real server gives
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

// --- the browser -------------------------------------------------------------------------------
const profile = mkdtempSync(join(tmpdir(), "pulsescape-offline-"));
const chrome = spawn(browser, [
  "--headless=new", "--no-first-run", `--user-data-dir=${profile}`, `--remote-debugging-port=${debugPort}`,
  "--enable-unsafe-swiftshader", "--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", "about:blank",
], { stdio: "ignore" });

const report = { problems: [], steps: {} };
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
  };
  const send = (method, params = {}) => new Promise((r) => { const n = ++id; pending.set(n, r); ws.send(JSON.stringify({ id: n, method, params })); });
  const evaluate = async (expression) => (await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true })).result?.result?.value;
  await send("Runtime.enable");
  await send("Page.enable");

  const url = `http://127.0.0.1:${pagePort}/phone/`;
  /** Open the page, give it (and any renewal of the copy) time, and say what is there. */
  const open = async (settleMs = 2500) => {
    const gets = pc.gets;
    await send("Page.navigate", { url });
    await wait(settleMs);
    // What the stored copy holds, read straight from the browser's stores (not through the page).
    const look = JSON.parse((await evaluate(`(async () => {
      const names = (await caches.keys()).sort();
      const stores = [];
      for (const name of names) {
        const cache = await caches.open(name);
        const keys = (await cache.keys()).map((request) => new URL(request.url).pathname);
        const versions = {};
        for (const file of ${JSON.stringify(CHANGED)}) {
          const text = await (await cache.match(file))?.text();
          versions[file] = text ? Number(/\\/\\/ version (\\d+)\\s*$/.exec(text)?.[1] ?? 0) : null;
        }
        stores.push({ name, files: keys.length, whole: keys.includes("/phone/__complete__"), versions });
      }
      // What the PAGE gets when it asks for the changed files (through the service worker).
      const served = {};
      for (const file of ${JSON.stringify(CHANGED)}) {
        try {
          const text = await (await fetch(file)).text();
          served[file] = Number(/\\/\\/ version (\\d+)\\s*$/.exec(text)?.[1] ?? 0);
        } catch (err) { served[file] = "failed: " + err.name; }
      }
      return JSON.stringify({
        stores, served,
        title: document.title, hasStart: !!document.getElementById("start"),
        offline: document.getElementById("st-offline")?.textContent ?? null,
        controlled: !!navigator.serviceWorker?.controller,
      });
    })()`)) ?? "{}");
    return { ...look, getsDuringLoad: pc.gets - gets };
  };
  /** Wait until the copy is whole (the first storing fetches ~15 MB of face model). */
  const untilStored = async () => {
    for (let i = 0; i < 120; i++) {
      const whole = await evaluate(`(async () => { for (const name of await caches.keys()) {
        if (await (await caches.open(name)).match("/phone/__complete__")) return true; } return false; })()`);
      if (whole) return true;
      await wait(500);
    }
    return false;
  };

  // 1. First visit: a copy is stored.
  await send("Page.navigate", { url });
  report.firstStored = await untilStored();
  report.steps.first = await open();
  // 2. Again, nothing changed on the PC.
  report.steps.unchanged = await open();
  // 3. Version 2 on the PC, but one of its files can't be fetched.
  pc.version = 2;
  pc.missing = "/engine/live.js";
  report.steps.halfNew = await open(4000);
  // 4. The PC is off.
  pc.gone = true;
  report.steps.pcOff = await open(4000);
  // 5. The PC is back and whole.
  pc.gone = false;
  pc.missing = null;
  report.steps.wholeNew = await open(5000);
  // 6. The PC is off again.
  pc.gone = true;
  report.steps.pcOffAgain = await open(4000);
  // 7. Out of the Wi-Fi's reach (outdoors): requests to the PC hang. How long until the page is up?
  pc.gone = false;
  pc.silent = true;
  const began = Date.now();
  await send("Page.navigate", { url });
  let openedMs = null;
  for (let i = 0; i < 150 && openedMs === null; i++) {
    await wait(100);
    // The row "Works without PC" is filled in by the page's own script, once it and all its files have loaded.
    const row = await evaluate(`document.getElementById("st-offline")?.textContent ?? null`).catch(() => null);
    if (row && row !== "–") openedMs = Date.now() - began;
  }
  report.steps.outOfReach = { openedMs, hasStart: await evaluate(`!!document.getElementById("start")`),
    offline: await evaluate(`document.getElementById("st-offline")?.textContent ?? null`) };
  await send("Browser.close").catch(() => {});
} catch (err) {
  report.problems.push(String(err?.stack ?? err));
} finally {
  chrome.kill();
  server.close();
  server.closeAllConnections?.();
  await wait(300);
  try { rmSync(profile, { recursive: true, force: true }); } catch {}
}
console.log(JSON.stringify(report));
process.exit(0);
