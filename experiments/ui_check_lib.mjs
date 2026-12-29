// What the checks of the new screens share: a spare server with throwaway folders, a headless
// browser that can be asked questions, and a film of one still picture for its stand-in camera.
// Used by ui_phone_check.mjs and ui_grade.mjs.
import { spawn, spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { connect, createServer as createTcp } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const REPO = fileURLToPath(new URL("..", import.meta.url));
// The repo's own Python, or another one named in PULSESCAPE_PYTHON (a copy of the repo without a .venv of its own).
export const python = process.env.PULSESCAPE_PYTHON || join(REPO, ".venv", "Scripts", "python.exe");
export const wait = (ms) => new Promise((r) => setTimeout(r, ms));
export const freePort = () => new Promise((resolve) => { const s = createTcp(); s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
export const answers = (port) => new Promise((resolve) => { const s = connect(port, "127.0.0.1"); s.once("connect", () => (s.destroy(), resolve(true))); s.once("error", () => resolve(false)); });
export const killTree = (child) => child?.pid && spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });

/**
 * A spare server on a free port. Its recordings, baselines and scans go to folders inside
 * `work` (a throwaway folder the caller deletes), so nothing of the owner's is touched.
 * Returns { child, port, env }; `env` is for other commands that must use the same folders.
 */
export async function spareServer(work) {
  const port = await freePort();
  const env = { ...process.env, PULSESCAPE_SCANS_DIR: join(work, "scans"), PULSESCAPE_RECORDINGS_DIR: join(work, "recordings"),
    PULSESCAPE_BASELINES_DIR: join(work, "baselines") };
  const child = spawn(python, ["-m", "pulsescape", "serve", "--port", String(port)], { cwd: REPO, stdio: "ignore", env });
  for (let i = 0; i < 150 && !(await answers(port)); i++) await wait(200);
  if (!(await answers(port))) {
    killTree(child);
    throw new Error("the spare server did not start");
  }
  return { child, port, env };
}

/** Start the browser and talk to its first page: { child, send, evaluate, shoot, errors, close }. */
export async function openBrowser(browser, extra, profile) {
  const debugPort = await freePort();
  const child = spawn(browser, ["--headless=new", "--no-first-run", `--user-data-dir=${profile}`, `--remote-debugging-port=${debugPort}`,
    "--enable-unsafe-swiftshader", "--ignore-certificate-errors", ...extra, "about:blank"], { stdio: "ignore" });
  let target = null;
  for (let i = 0; i < 100 && !target; i++) {
    await wait(200);
    target = await fetch(`http://127.0.0.1:${debugPort}/json`).then((r) => r.json()).then((l) => l.find((t) => t.type === "page")).catch(() => null);
  }
  if (!target) {
    killTree(child);
    throw new Error("the browser did not start");
  }
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve) => (ws.onopen = resolve));
  let nextId = 1;
  const waiting = new Map();
  const errors = [];
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && waiting.has(m.id)) { waiting.get(m.id)(m); waiting.delete(m.id); }
    if (m.method === "Runtime.exceptionThrown") errors.push(m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text);
  };
  const send = (method, params = {}) => new Promise((resolve) => { const id = nextId++; waiting.set(id, resolve); ws.send(JSON.stringify({ id, method, params })); });
  const evaluate = async (expression) => (await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })).result?.result?.value;
  const shoot = async (file) => writeFileSync(file, Buffer.from((await send("Page.captureScreenshot", { format: "png" })).result.data, "base64"));
  return { child, send, evaluate, shoot, errors, close: () => ws.close() };
}

/**
 * A short film of one still picture for the browser's stand-in camera: 1280 x 720, the size
 * the page asks a camera for, with the whole picture fitted inside it (nothing cut off, black
 * at the sides). So the picture here lies on its side compared with an iPhone's. The browser
 * itself reads the JPEG (this project has no picture library on the PC side); the film's
 * format (Y4M) is plain: a line of text with the size and speed, then for every frame the
 * word FRAME, the brightness of every pixel, and two colour planes at half the size each way.
 */
export async function filmOf(browser, pictureFile, filmFile, profile) {
  const W = 1280, H = 720;
  const b = await openBrowser(browser, [], profile);
  try {
    const data = `data:image/jpeg;base64,${readFileSync(pictureFile).toString("base64")}`;
    const frame = await b.evaluate(`(async () => {
      const img = new Image();
      img.src = ${JSON.stringify(data)};
      await img.decode();
      const W = ${W}, H = ${H};
      const k = Math.min(W / img.naturalWidth, H / img.naturalHeight);
      const c = new OffscreenCanvas(W, H);
      const g = c.getContext("2d");
      g.fillStyle = "#000";
      g.fillRect(0, 0, W, H);
      g.drawImage(img, (W - img.naturalWidth * k) / 2, (H - img.naturalHeight * k) / 2, img.naturalWidth * k, img.naturalHeight * k);
      const p = g.getImageData(0, 0, W, H).data;
      const out = new Uint8Array(W * H * 1.5);
      const u = new Float32Array((W / 2) * (H / 2)), v = new Float32Array((W / 2) * (H / 2));
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
        const i = 4 * (y * W + x), r = p[i], gr = p[i + 1], bl = p[i + 2];
        out[y * W + x] = Math.round(0.299 * r + 0.587 * gr + 0.114 * bl);
        const j = (y >> 1) * (W / 2) + (x >> 1);
        u[j] += (-0.168736 * r - 0.331264 * gr + 0.5 * bl + 128) / 4;
        v[j] += (0.5 * r - 0.418688 * gr - 0.081312 * bl + 128) / 4;
      }
      for (let j = 0; j < u.length; j++) { out[W * H + j] = Math.round(u[j]); out[W * H + u.length + j] = Math.round(v[j]); }
      let text = "";
      for (let i = 0; i < out.length; i += 32768) text += String.fromCharCode(...out.subarray(i, i + 32768));
      return btoa(text);
    })()`);
    if (!frame) throw new Error(`the browser could not read ${pictureFile}`);
    const one = Buffer.concat([Buffer.from("FRAME\n"), Buffer.from(frame, "base64")]);
    writeFileSync(filmFile, Buffer.concat([Buffer.from(`YUV4MPEG2 W${W} H${H} F30:1 Ip A1:1 C420jpeg\n`), ...Array(15).fill(one)]));
    b.close();
  } finally {
    killTree(b.child);
  }
}
