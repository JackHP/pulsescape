// Does the new desktop screen follow live data, and does it hold still while it does?
//
//   node experiments/ui_live_check.mjs <chrome.exe or msedge.exe> [folder for screenshots]
//
// What it does, with the real server and the real page:
//   1. starts a spare server on a free port (its recordings, baselines and scans go to a
//      throwaway folder: the real ones are not touched),
//   2. opens /ui/preview/viewer.html in a headless browser,
//   3. runs the simulator (a fake phone with a pulse of 72) for a while, then lets it stop,
//   4. looks at the page once a second and writes down what the numeral, the ladder and the
//      flag windows show, and where every part of the screen is.
// It passes when: nothing but "NO PHONE" before the phone; the numeral goes from hatched
// blocks to digits and ends solid and fused ("clear") at about 72; when the simulator stops a
// flag drops and the reading is dimmed; and no part of the screen has moved or changed size
// from the first look to the last.
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { connect, createServer as createTcp } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = fileURLToPath(new URL("..", import.meta.url));
const [browser, shotsDir = join(REPO, "experiments", "scratch", "ui_live_check")] = process.argv.slice(2);
if (!browser) {
  console.error("usage: node experiments/ui_live_check.mjs <browser.exe> [folder for screenshots]");
  process.exit(2);
}
const SIM_S = 55; // how long the fake phone runs
const BPM = 72;
const python = join(REPO, ".venv", "Scripts", "python.exe");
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

// What the page shows right now, read from the page itself.
const PROBE = `(() => {
  const q = (s) => document.querySelector(s);
  const rect = (s) => { const r = q(s).getBoundingClientRect(); return s + " " + [r.x, r.y, r.width, r.height].map((v) => Math.round(v * 10) / 10).join(","); };
  const n = q("#numeral");
  return JSON.stringify({
    lit: q("#ladder .on")?.textContent ?? null,
    text: q("#numeral .upper").textContent, upper: q("#numeral .upper").dataset.form, lower: q("#numeral .lower").dataset.form,
    shift: q("#numeral .lower").style.getPropertyValue("--shift"), fused: n.dataset.fused === "1", old: n.classList.contains("is-old"),
    flags: [...document.querySelectorAll("#flags .flag")].map((f) => (f.dataset.down === "1" ? f.querySelector(".down span").textContent : null)),
    note: q("#note .value").textContent,
    faceOld: q("#face").classList.contains("is-old"),
    rects: ["#numeral", "#ladder", "#scale", "#note", "#face", "#face3d", "#key", "#caption", "#recorder", "#flags", ".plate", "#views", "#region", "#builder"].map(rect),
  });
})()`;

const work = mkdtempSync(join(tmpdir(), "pulsescape-ui-live-"));
mkdirSync(shotsDir, { recursive: true });
let server = null, chrome = null, sim = null;
const problems = [];
const looks = [];
try {
  const port = await freePort();
  const env = { ...process.env, PULSESCAPE_SCANS_DIR: join(work, "scans"), PULSESCAPE_RECORDINGS_DIR: join(work, "recordings"),
    PULSESCAPE_BASELINES_DIR: join(work, "baselines") };
  server = spawn(python, ["-m", "pulsescape", "serve", "--port", String(port)], { cwd: REPO, stdio: "ignore", env });
  for (let i = 0; i < 150 && !(await answers(port)); i++) await wait(200);
  if (!(await answers(port))) throw new Error("the server did not start");

  const debugPort = await freePort();
  chrome = spawn(browser, ["--headless=new", "--no-first-run", `--user-data-dir=${join(work, "profile")}`, `--remote-debugging-port=${debugPort}`,
    "--enable-unsafe-swiftshader", "--ignore-certificate-errors", "--window-size=1920,1080", "about:blank"], { stdio: "ignore" });
  let target = null;
  for (let i = 0; i < 100 && !target; i++) {
    await wait(200);
    target = await fetch(`http://127.0.0.1:${debugPort}/json`).then((r) => r.json()).then((l) => l.find((t) => t.type === "page")).catch(() => null);
  }
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve) => (ws.onopen = resolve));
  let nextId = 1;
  const waiting = new Map();
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && waiting.has(m.id)) { waiting.get(m.id)(m); waiting.delete(m.id); }
    if (m.method === "Runtime.exceptionThrown") problems.push("page error: " + (m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text));
  };
  const send = (method, params = {}) => new Promise((resolve) => { const id = nextId++; waiting.set(id, resolve); ws.send(JSON.stringify({ id, method, params })); });
  const look = async (label) => {
    const value = (await send("Runtime.evaluate", { expression: PROBE, returnByValue: true })).result?.result?.value;
    const seen = { label, ...JSON.parse(value) };
    looks.push(seen);
    return seen;
  };
  const shoot = async (name) => {
    const png = (await send("Page.captureScreenshot", { format: "png" })).result?.data;
    writeFileSync(join(shotsDir, `${name}.png`), Buffer.from(png, "base64"));
  };
  await send("Page.enable");
  await send("Runtime.enable");
  await send("Emulation.setDeviceMetricsOverride", { width: 1920, height: 1080, deviceScaleFactor: 1, mobile: false });
  await send("Page.navigate", { url: `https://localhost:${port}/ui/preview/viewer.html` });
  for (let i = 0; i < 60; i++) {
    await wait(250);
    if ((await send("Runtime.evaluate", { expression: "document.documentElement.dataset.ready === '1'", returnByValue: true })).result?.result?.value) break;
  }
  await wait(1500);

  // ---- before any phone
  const before = await look("before");
  await shoot("1-no-phone");
  if (before.flags[0] !== "NO PHONE") problems.push(`before the phone, the source window should say NO PHONE, not ${before.flags[0]}`);
  if (before.text !== "") problems.push(`before the phone there should be no digits, not "${before.text}"`);

  // ---- the fake phone
  sim = spawn(python, ["-m", "pulsescape", "simulate", "--bpm", String(BPM), "--seconds", String(SIM_S), "--port", String(port)], { cwd: REPO, stdio: "ignore", env });
  const shots = { 4: "2-collecting", 25: "3-settling", [SIM_S - 5]: "4-settled" };
  for (let s = 1; s <= SIM_S + 12; s++) {
    await wait(1000);
    await look(`${s} s`);
    if (shots[s]) await shoot(shots[s]);
  }
  await shoot("5-phone-gone");
  ws.close();

  // ---- what was seen
  // "during" = from the first look at which the fake phone had connected, to just before it stopped
  const first = looks.findIndex((l) => l.flags[0] !== "NO PHONE");
  const during = looks.filter((l, i) => first >= 0 && i >= first && parseInt(l.label, 10) <= SIM_S - 2);
  if (first < 0) problems.push("the page never noticed the phone");
  const after = looks.at(-1);
  for (const l of looks) console.log(`${l.label.padStart(6)}  ${(l.lit ?? "-").padEnd(10)} "${l.text}" ${l.upper}/${l.lower} shift ${l.shift || 0}${l.fused ? " fused" : ""}${l.old ? " OLD" : ""}  [${l.flags.map((f) => f ?? "").join(" | ")}]  ${l.note}`);
  const order = [...new Set(during.map((l) => l.lit))];
  if (!during.some((l) => l.text === "" && l.upper === "hatched")) problems.push("the numeral never showed hatched blocks while collecting");
  const clear = during.filter((l) => l.lit === "clear");
  if (!clear.length) problems.push(`the reading never became clear (states seen: ${order.join(", ")})`);
  for (const l of clear) {
    if (!(l.fused && l.upper === "solid" && l.lower === "solid" && (l.shift === "0px" || l.shift === ""))) problems.push(`at ${l.label} "clear" was not drawn solid and fused`);
    if (Math.abs(Number(l.text) - BPM) > 2) problems.push(`at ${l.label} the clear reading was ${l.text}, the simulated pulse is ${BPM}`);
  }
  for (const l of during) if (l.lit !== "clear" && (l.fused || l.upper === "solid" || l.lower === "solid")) problems.push(`at ${l.label} a reading that is "${l.lit}" was drawn solid or fused`);
  if (during.some((l) => l.flags[0] !== "SIMULATOR")) problems.push("while the simulator ran, the source window did not say SIMULATOR throughout");
  if (after.flags[0] !== "PHONE GONE") problems.push(`after the simulator stopped the source window should say PHONE GONE, not ${after.flags[0]}`);
  if (!after.old) problems.push("after the simulator stopped the reading was not dimmed as old");
  if (clear.length && after.text !== clear.at(-1).text) problems.push(`the reading kept after the stop (${after.text}) is not the last one shown (${clear.at(-1).text})`);
  const moved = new Set();
  for (const l of looks) l.rects.forEach((r, i) => { if (r !== looks[0].rects[i]) moved.add(`${looks[0].rects[i]} -> ${r} (${l.label})`); });
  for (const m of [...moved].slice(0, 6)) problems.push(`something moved: ${m}`);
  console.log(`\nstates seen while it ran, in order: ${order.join(" > ")}`);
  console.log(`looks: ${looks.length}; every part stayed in place: ${moved.size === 0 ? "yes" : "NO"}`);
  console.log(`screenshots: ${shotsDir}`);
} catch (err) {
  problems.push(String(err?.stack ?? err));
} finally {
  killTree(sim);
  killTree(chrome);
  killTree(server);
  await wait(600);
  rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
}
if (problems.length) {
  console.log("\nFAILED:\n  " + problems.join("\n  "));
  process.exit(1);
}
console.log("\nPASSED");
