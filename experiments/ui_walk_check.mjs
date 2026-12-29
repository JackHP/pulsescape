// The walking page (/phone/walk.html), opened in a headless browser the size of an iPhone, with a
// stand-in camera whose picture of a face PULSES: a still portrait whose colour is made to change
// 72 times a minute, a few thousandths of its brightness, as blood does to skin. So the page's own
// pulse maths (web/engine/) really finds a rate, and the whole page is seen working.
//
//   node experiments/ui_walk_check.mjs <chrome.exe> <a picture of one face, .jpg> [folder for pictures] [--far]
//
// Usual run: the intro, Setup before Start (front / rear), collecting, a best guess, the rate
// settling, the trace, Setup while running (the cameras listed, the picture blurred behind it),
// the pulse view, nothing drawn, the far shot switched on and off by hand, Stop.
// --far: the face only about 60 px wide in the picture (as a telephoto lens gives it at 100 m and
// more), the far shot chosen in Setup before Start with a distance typed in: the face looked for
// and found, the loupe, the dimension line, the distance "entered", Setup blurred, back to near.
//
// The pulse is made up and perfectly regular, the face perfectly still: this shows that the page
// works and how it looks, not how well the maths does on a real face (that is the iPhone's to show).
// A spare server on a free port with throwaway folders: nothing of yours is touched.
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REPO, killTree, openBrowser, spareServer, wait } from "./ui_check_lib.mjs";

const args = process.argv.slice(2);
const FAR = args.includes("--far");
const [browser, picture, outDir = join(REPO, "experiments", "scratch", FAR ? "ui_walk_check_far" : "ui_walk_check")] = args.filter((a) => a !== "--far");
if (!browser || !picture) {
  console.error("usage: node experiments/ui_walk_check.mjs <chrome.exe> <a picture of one face, .jpg> [folder for pictures] [--far]");
  process.exit(2);
}
const BPM = 72;

/**
 * A film for the stand-in camera: the picture upright (720 x 1280, as an iPhone gives it), cut round
 * the face (`scale` 1.4: as a phone held at arm's length sees it; 0.25: a face about 60 px wide),
 * and its colour changed with a made-up pulse: green most, blue less, red a little (roughly how
 * blood changes skin's colour). The change is smaller than one step of brightness, so each pixel
 * gets a fixed random offset first ("dither"): averaged over a patch of skin, the pulse then comes
 * through smoothly instead of in steps. Exactly BEATS beats long, so it repeats without a jump.
 */
async function pulsingFilm(browser, pictureFile, filmFile, profile, { bpm = BPM, beats = 3, size = 0.006, scale = 1.4 } = {}) {
  const W = 720, H = 1280, FPS = 30;
  const b = await openBrowser(browser, [], profile);
  let planes;
  try {
    const data = `data:image/jpeg;base64,${readFileSync(pictureFile).toString("base64")}`;
    // The face of the usual sample portrait (820 x 1024) is about x 280-525, y 30-350; any
    // portrait framed like it works. Scaled and centred a little below the face.
    const text = await b.evaluate(`(async () => {
      const img = new Image();
      img.src = ${JSON.stringify(data)};
      await img.decode();
      const W = ${W}, H = ${H}, k = ${scale} * 820 / img.naturalWidth, cx = 0.49 * img.naturalWidth, cy = 0.254 * img.naturalHeight;
      const c = new OffscreenCanvas(W, H);
      const g = c.getContext("2d");
      g.fillStyle = "#2e2c2a";
      g.fillRect(0, 0, W, H);
      g.drawImage(img, W / 2 - cx * k, H / 2 - cy * k, img.naturalWidth * k, img.naturalHeight * k);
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
      let s = "";
      for (let i = 0; i < out.length; i += 32768) s += String.fromCharCode(...out.subarray(i, i + 32768));
      return btoa(s);
    })()`);
    if (!text) throw new Error(`the browser could not read ${pictureFile}`);
    planes = Buffer.from(text, "base64");
  } finally {
    b.close();
    killTree(b.child);
  }
  // The colour change of one heartbeat, as a fraction of the brightness: (red, green, blue) =
  // (0.3, 1, 0.45) times `size` times the shape below. In the film's own terms (brightness Y and
  // the two colour planes U, V), that is these multiples of `size` times the pixel's brightness:
  const [dr, dg, db] = [0.3, 1, 0.45];
  const dY = 0.299 * dr + 0.587 * dg + 0.114 * db;
  const dU = -0.168736 * dr - 0.331264 * dg + 0.5 * db;
  const dV = 0.5 * dr - 0.418688 * dg - 0.081312 * db;
  const shape = (phase) => 0.8 * Math.sin(phase) + 0.3 * Math.sin(2 * phase - 1.0); // a steep rise, a slower fall
  const frames = Math.round((beats * 60 * FPS) / bpm);
  // And the light wobbles a little, as real light does, all colours alike. Without it, red would
  // change ONLY with the pulse, and the cleaned trace (web/engine/clean.js), which takes out what
  // red can explain because red usually follows the light, would take the pulse out with it. The
  // wobble repeats with the film (once and twice per film: 24 and 48 a minute), away from the pulse.
  const light = (f) => 0.005 * Math.sin((2 * Math.PI * f) / frames) + 0.003 * Math.sin((4 * Math.PI * f) / frames + 1);
  let seed = 12345;
  const dither = new Float32Array(W * H * 1.5).map(() => ((seed = (seed * 1103515245 + 12345) >>> 0) / 2 ** 32) - 0.5);
  const fd = openSync(filmFile, "w");
  writeSync(fd, `YUV4MPEG2 W${W} H${H} F${FPS}:1 Ip A1:1 C420jpeg\n`);
  const frame = Buffer.alloc(planes.length);
  const quarter = (W / 2) * (H / 2);
  for (let f = 0; f < frames; f++) {
    const p = size * shape((2 * Math.PI * f * bpm) / 60 / FPS);
    const l = light(f);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const i = y * W + x, Y = planes[i];
      frame[i] = Y > 30 ? Math.max(0, Math.min(255, Math.round(Y * (1 + l) + Y * p * dY + dither[i]))) : Y;
    }
    for (let j = 0; j < quarter; j++) {
      const Y = planes[((j / (W / 2)) | 0) * 2 * W + (j % (W / 2)) * 2];
      const u = W * H + j, v = W * H + quarter + j;
      frame[u] = Y > 30 ? Math.max(0, Math.min(255, Math.round(128 + (planes[u] - 128) * (1 + l) + Y * p * dU + dither[u]))) : planes[u];
      frame[v] = Y > 30 ? Math.max(0, Math.min(255, Math.round(128 + (planes[v] - 128) * (1 + l) + Y * p * dV + dither[v]))) : planes[v];
    }
    writeSync(fd, "FRAME\n");
    writeSync(fd, frame);
  }
  closeSync(fd);
  return frames;
}

const work = mkdtempSync(join(tmpdir(), "pulsescape-walk-look-"));
mkdirSync(outDir, { recursive: true });
let server = null, chrome = null;
const failures = [];
const expect = (ok, what) => { console.log(`${ok ? "ok  " : "FAIL"} ${what}`); if (!ok) failures.push(what); };
try {
  const film = join(work, "face.y4m");
  const frames = await pulsingFilm(browser, picture, film, join(work, "profile-film"), { scale: FAR ? 0.25 : 1.4 });
  console.log(`stand-in camera: ${frames} frames, ${BPM} a minute, repeating; the face ${FAR ? "about 60" : "about 340"} px wide`);
  const spare = await spareServer(work);
  server = spare.child;
  const { port } = spare;
  const page = await openBrowser(browser, ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", `--use-file-for-fake-video-capture=${film}`], join(work, "profile"));
  chrome = page.child;
  const { send, evaluate, errors } = page;
  const shoot = (name) => page.shoot(join(outDir, `${name}.png`));
  const until = async (what, expression, seconds = 30) => {
    for (let i = 0; i < seconds * 4; i++) { if (await evaluate(expression)) return true; await wait(250); }
    console.log(`TIMED OUT waiting for ${what}`);
    return false;
  };
  const click = (id) => evaluate(`document.getElementById(${JSON.stringify(id)}).click(); 1`);
  const type = (id, value) => evaluate(`(() => { const e = document.getElementById(${JSON.stringify(id)}); e.value = ${JSON.stringify(value)}; e.dispatchEvent(new Event("input")); return 1; })()`);
  // Where the fixed parts are: they must be in the same place in every state.
  const RECTS = `JSON.stringify(["#plate", "#panel", "#flags", "#note", "#rate", "#ladder", "#trace", "#controls", "#setup-key", "#picture"].map((s) => { const r = document.querySelector(s).getBoundingClientRect(); return s + " " + [r.x, r.y, r.width, r.height].map((v) => Math.round(v * 10) / 10).join(","); }))`;
  const inked = (selector, every = 4) => `(() => { const c = document.querySelector(${JSON.stringify(selector)}); if (!c.width) return 0; const d = c.getContext("2d").getImageData(0, 0, c.width, c.height).data; let n = 0; for (let i = 3; i < d.length; i += ${every * 4}) n += d[i] > 0; return n; })()`;
  const LOOK = `JSON.stringify({
    idle: document.body.classList.contains("idle"), far: document.body.classList.contains("far"),
    note: document.querySelector("#note .value").textContent,
    flags: [...document.querySelectorAll("#flags .flag")].map((f) => (f.dataset.down === "1" ? f.querySelector(".down span").textContent : null)),
    lit: document.querySelector("#ladder .on")?.textContent ?? null,
    bars: document.querySelectorAll("#ladder .reached").length,
    bpm: document.getElementById("bpm").textContent, form: document.getElementById("bpm").dataset.form,
    count: document.getElementById("count").textContent, time: document.getElementById("running-time").textContent,
    start: !document.getElementById("start").hidden, stop: !document.getElementById("stop").hidden,
    trace: ${inked("#trace canvas", 1)}, overlay: ${inked("#overlay")}, loupe: ${inked("#loupe canvas", 1)},
    loupeShown: getComputedStyle(document.getElementById("loupe")).display !== "none",
    zoombar: getComputedStyle(document.getElementById("zoombar")).display !== "none",
    marks: document.getElementById("marks").textContent,
    facts: [document.getElementById("loupe-px").textContent, document.getElementById("loupe-m").textContent],
    askDistance: getComputedStyle(document.getElementById("loupe-distance")).display !== "none",
    loupeLeft: document.getElementById("loupe").classList.contains("left"),
    sheet: !document.getElementById("sheet").hidden,
    blur: getComputedStyle(document.getElementById("picture")).filter,
    facing: window.pulsescapePhone.snapshot().facing,
    views: ["mesh", "pulse", "none"].filter((v) => document.getElementById("view-" + v).classList.contains("on")),
    shot: ["near", "far"].filter((v) => document.getElementById("shot-" + v).classList.contains("on")),
    fps: document.getElementById("st-fps").textContent, link: document.getElementById("st-link").textContent, rec: document.getElementById("st-rec").textContent,
  })`;
  const look = async () => JSON.parse(await evaluate(LOOK));
  const STATES = ["collecting", "best guess", "likely", "clear"];
  const FORMS = { collecting: "hatched", "best guess": "outline", likely: "grey", clear: "solid" };

  /** Follow the page once a second for up to `seconds` (or until clear after `atLeast`), a picture at each new state. */
  async function follow(prefix, seconds = 90, atLeast = 25) {
    const seen = [];
    let last = null;
    for (let s = 0; s < seconds; s++) {
      await wait(1000);
      const now = await look();
      if (s % 10 === 9) {
        // what the phone's own maths says: the rate followed over the last minute, the 10 s reading's own
        const e = JSON.parse(await evaluate(`JSON.stringify(window.pulsescapePhone.snapshot().estimate)`));
        console.log(`  ${s + 1} s: followed ${e?.bpm ?? "-"}, 10 s reading ${e?.reading ?? "-"}, ${e?.clarity ?? e?.status}${e?.why ? ` (${e.why})` : ""}; face ${now.flags[1] ?? "found"}`);
      }
      if (!last || now.lit !== last.lit) {
        seen.push(`${s + 1} s: ${now.lit} ${now.bpm || now.count || ""}`.trim());
        await shoot(`${prefix}-${String(seen.length).padStart(2, "0")}-${(now.lit ?? "none").replace(" ", "-")}`);
      }
      last = now;
      if (now.lit === "clear" && s > atLeast) break;
    }
    console.log("states:", seen.join(" | "));
    return seen;
  }

  /** What the page itself must get right whatever the maths makes of the film: the number and bars as the state says. */
  async function drawnAsItSays(info = false) {
    const now = await look();
    const estimate = JSON.parse(await evaluate(`JSON.stringify(window.pulsescapePhone.snapshot().estimate)`));
    const reading = `the 10 s reading finds the film's rate (${estimate?.reading}, made ${BPM})`;
    if (info) console.log(`info: ${reading}`);
    else expect(Math.abs(estimate?.reading - BPM) <= 3, reading);
    if (now.lit) {
      expect(STATES.includes(now.lit) && now.form === FORMS[now.lit], `the number is drawn as its state says (${now.form} for ${now.lit})`);
      expect(now.bars === STATES.indexOf(now.lit) + 1, `HOW SURE: the bars filled up to it (${now.bars} for ${now.lit})`);
    }
    // "clear" means the rate followed over the minute and the 10 s reading agree within 3 a minute
    // (web/engine/live.js AGREE_BPM); the number shown is the followed one, rounded.
    if (now.lit === "clear") expect(Math.abs(Number(now.bpm) - estimate?.reading) <= 4, `clear: the number agrees with the 10 s reading (${now.bpm} and ${estimate?.reading})`);
    return now;
  }

  await send("Page.enable");
  await send("Runtime.enable");
  await send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await send("Page.navigate", { url: `https://localhost:${port}/phone/walk.html` });
  expect(await until("the page", "document.documentElement.dataset.ready === '1'"), "the page opens");
  await wait(1000);
  const rects0 = await evaluate(RECTS);
  const before = await look();
  await shoot("1-before-start");
  expect(before.idle && before.start && !before.stop, "before Start: the intro in the picture's place, the START key");
  expect(before.flags.every((f) => f === null) && before.lit === null && before.bpm === "", "before Start: no flags, no state lit, no number");
  expect(before.time === "0:00", `the time running is 0:00 (${before.time})`);
  expect(!/blur/.test(before.blur), `the picture is sharp while Setup is closed (${before.blur})`);
  expect(before.shot.join() === "near", `the shot is at arm's length to begin with (${before.shot})`);

  // Setup before Start: front or rear for the camera Start opens; the picture blurs behind it
  await click("setup-key");
  await wait(400);
  await shoot("2-setup-before-start");
  expect(/blur/.test((await look()).blur), "Setup open: the picture behind it is blurred");
  await click("face-rear");
  await wait(400);
  const rear = await look();
  await click("face-front");
  await wait(400);
  const front = await look();
  expect(rear.facing === "environment" && front.facing === "user", `Setup before Start: REAR then FRONT choose the camera Start opens (${rear.facing}, ${front.facing})`);
  if (FAR) {
    await click("shot-far");
    await type("distance", "120");
    await wait(400);
    await shoot("2-setup-far");
    expect((await look()).shot.join() === "far", "FAR, ON A TRIPOD is in force once pressed");
  }
  await click("sheet-done");
  await wait(300);
  expect(!/blur/.test((await look()).blur), "Setup closed: the picture is sharp again");

  await click("start");
  expect(await until("the camera to run", `!document.body.classList.contains("idle")`, 60), "Start: the camera runs");
  const rects1 = await evaluate(RECTS);

  if (!FAR) {
    const seen = await follow("3");
    await shoot("4-running");
    const running = await drawnAsItSays();
    console.log("running:", JSON.stringify(running));
    expect(running.stop && !running.start, "while running: STOP in START's place");
    expect(/^\d:\d\d$/.test(running.time) && running.time !== "0:00", `the time running counts (${running.time})`);
    expect(running.link === "open" && /PC/.test(running.rec), `the frames go to the PC (link ${running.link}, kept "${running.rec}")`);
    expect(seen.some((x) => /collecting/.test(x)), "it says collecting first");
    const clearAt = seen.find((x) => / clear /.test(x));
    console.log(`info: ${clearAt ? `clear first at ${clearAt}` : "not clear within 90 s on this made-up film"}`);
    expect(running.trace > 200, `the trace is drawn (${running.trace} pixels)`);
    expect(running.overlay > 50, `the face's points and the patches are drawn on the picture (${running.overlay})`);
    expect(!running.loupeShown && !running.zoombar && running.marks === "", "at arm's length: no loupe, no zoom bar, no marks");
    const a = await evaluate(`document.querySelector("#trace canvas").toDataURL()`);
    await wait(300);
    const b = await evaluate(`document.querySelector("#trace canvas").toDataURL()`);
    expect(a !== b, "the trace moves on between updates");

    // Setup while running: the cameras listed, what is drawn on the picture
    await click("setup-key");
    await wait(500);
    await shoot("5-setup-running");
    const sheet = JSON.parse(await evaluate(`JSON.stringify({ open: !document.getElementById("sheet").hidden,
      cameras: document.getElementById("camera-select").options.length, panel: !document.getElementById("camera-panel").hidden,
      later: !document.getElementById("lens-later").hidden })`));
    expect(sheet.open && sheet.panel && !sheet.later && sheet.cameras >= 2, `SETUP lists the cameras to choose from (${sheet.cameras})`);
    expect(/blur/.test((await look()).blur), "Setup open while running: the picture behind it is blurred");
    await click("view-pulse");
    await wait(600);
    expect((await look()).views.join() === "pulse", "PULSE is in force once pressed");
    await click("sheet-done");
    await wait(8000);
    await shoot("7-pulse-view");
    console.log(`info: the pulse view says "${await evaluate(`document.getElementById("pulse-status").textContent`)}"`);
    await click("setup-key");
    await click("view-none");
    await click("sheet-done");
    await wait(1200);
    const none = await look();
    expect(none.views.join() === "none" && none.overlay === 0, `NOTHING: nothing drawn on the picture (${none.overlay})`);
    await click("setup-key");
    await click("view-mesh");
    await click("sheet-done");
    await wait(1200);
    const mesh = await look();
    expect(mesh.views.join() === "mesh" && mesh.overlay > 50, "POINTS AND PATCHES: drawn again");

    // The far shot by hand, on this near face: the loupe, the marks, the points and patches off
    await click("setup-key");
    await click("shot-far");
    await click("sheet-done");
    await wait(1500);
    const asking = await look();
    expect(asking.loupeShown && asking.askDistance && asking.facts[1] === "", "FAR with no distance typed: the loupe has a key that asks for it");
    await click("loupe-distance");
    await wait(400);
    const asked0 = await look();
    expect(asked0.sheet && (await evaluate(`document.activeElement?.id`)) === "distance", "that key opens Setup at the distance");
    await type("distance", "85");
    await click("sheet-done");
    await wait(1500);
    const far = await look();
    await shoot("8-far-by-hand");
    expect(far.far && far.views.join() === "none", `FAR: the points and patches go off (${far.views})`);
    expect(far.loupeShown && far.loupe > 1000, `FAR: the face enlarged in the loupe (${far.loupe} pixels)`);
    expect(/^\d+ px wide$/.test(far.facts[0]) && far.facts[1] === "85 m, entered" && !far.askDistance, `FAR: with the enlarged face its width and the distance as entered ("${far.facts.join(" / ")}"), the key gone`);
    expect(/^\d+ px$/.test(far.marks), `FAR: under the face itself a line and its width only ("${far.marks}")`);
    // The loupe keeps to the side the face is not on. The stand-in face is in the middle, so lend
    // the page a face at the right of the picture as shown, then one at the left.
    const lendBox = (left) => evaluate(`(() => { const p = window.pulsescapePhone; window.__box ??= p.snapshot; const mirrored = !document.getElementById("stage").classList.contains("unmirrored");
      const shown = ${left}; const at = mirrored ? 1 - shown : shown;
      p.snapshot = () => ({ ...window.__box.call(p), box: { left: at - 0.05, right: at + 0.05, top: 0.4, bottom: 0.5 } }); return 1; })()`);
    await lendBox(0.8);
    await wait(700);
    const atRight = await look();
    await shoot("8-far-face-at-the-right");
    await lendBox(0.2);
    await wait(700);
    const atLeft = await look();
    await evaluate(`(() => { window.pulsescapePhone.snapshot = window.__box; return 1; })()`);
    expect(atRight.loupeLeft && !atLeft.loupeLeft, `the loupe keeps to the side the face is not on (face at the right: loupe ${atRight.loupeLeft ? "left" : "right"}; at the left: ${atLeft.loupeLeft ? "left" : "right"})`);
    expect(!far.zoombar, "FAR: no zoom bar, since this camera offers no zoom");
    // The stand-in camera has no zoom: lend the page one (1 to 10, at 3) and see the bar ask for 7.
    await evaluate(`(() => { const p = window.pulsescapePhone; window.__zoom = { snapshot: p.snapshot, setZoom: p.setZoom, asked: [] };
      p.snapshot = () => ({ ...window.__zoom.snapshot.call(p), zoom: { name: "zoom", kind: "range", min: 1, max: 10, step: 0.1, value: 3 } });
      p.setZoom = (v) => (window.__zoom.asked.push(v), true); return 1; })()`);
    await wait(700);
    await shoot("8-far-with-a-zoom");
    const lent = await look();
    const bar = JSON.parse(await evaluate(`JSON.stringify({ value: document.getElementById("zoom-value").textContent, max: document.getElementById("zoom").max })`));
    expect(lent.zoombar && bar.value === "3.0" && bar.max === "10", `FAR with a zoom: the zoom bar at the bottom of the picture (${bar.value} of ${bar.max})`);
    await evaluate(`(() => { const z = document.getElementById("zoom"); z.value = "7"; z.dispatchEvent(new Event("input")); z.dispatchEvent(new Event("change")); return 1; })()`);
    const asked = JSON.parse(await evaluate(`(() => { const p = window.pulsescapePhone; p.snapshot = window.__zoom.snapshot; p.setZoom = window.__zoom.setZoom; return JSON.stringify(window.__zoom.asked); })()`));
    expect(asked.join() === "7", `moving it asks the camera for that zoom when the finger lifts (${asked})`);
    await click("setup-key");
    await click("shot-near");
    await click("sheet-done");
    await wait(1200);
    const near = await look();
    expect(!near.far && near.views.join() === "mesh" && !near.loupeShown && near.marks === "", "AT ARM'S LENGTH again: points and patches back, no loupe, no marks");
    const rects2 = await evaluate(RECTS);
    expect(rects0 === rects1 && rects1 === rects2, "the fixed parts did not move: before Start, starting, running, after Setup");
    if (!(rects0 === rects1 && rects1 === rects2)) console.log([rects0, rects1, rects2].join("\n"));

    // A shorter screen: Safari with its bars showing on a 390-wide iPhone
    await send("Emulation.setDeviceMetricsOverride", { width: 390, height: 664, deviceScaleFactor: 2, mobile: true });
    await wait(1500);
    await shoot("9-safari-bars-showing");
    const pic = JSON.parse(await evaluate(`JSON.stringify(document.getElementById("picture").getBoundingClientRect())`));
    console.log(`the picture at 390 x 664: ${Math.round(pic.width)} x ${Math.round(pic.height)}`);
    await send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  } else {
    // A face of about 60 px: looked for in cut-outs of the picture, then followed
    expect(await until("the small face to be found", `/ px/.test(document.getElementById("marks").textContent)`, 60), "the small face is found: a dimension line under it");
    await wait(2000);
    const found = await look();
    await shoot("3-found");
    console.log("found:", JSON.stringify(found));
    expect(found.far && found.views.join() === "none", `the points and patches are off on the far shot (${found.views})`);
    expect(found.loupeShown && found.loupe > 1000, `the face enlarged in the loupe (${found.loupe} pixels)`);
    expect(found.facts[1] === "120 m, entered" && !found.askDistance, `the distance as entered, with the enlarged face ("${found.facts.join(" / ")}")`);
    expect(found.facts[0] === `${found.marks.match(/(\d+) px/)?.[1]} px wide`, `the loupe and the line under the face give the same width ("${found.facts[0]}", "${found.marks}")`);
    const px = Number(found.marks.match(/(\d+) px/)?.[1]);
    expect(px > 30 && px < 100, `the face's width in the picture (${px} px)`);
    expect(!found.zoombar, "no zoom bar, since this camera offers no zoom");
    await follow("4", 90, 20);
    await shoot("5-running");
    const running = await drawnAsItSays(true);
    console.log("running:", JSON.stringify(running));
    expect(running.trace > 200, `the trace is drawn (${running.trace} pixels)`);
    // A tap where nobody is (the person walked on): the search looks only there at first, then
    // everywhere as well, finds the face again and ends the pointing by itself.
    await evaluate(`(() => { const r = document.getElementById("overlay").getBoundingClientRect(); const p = document.getElementById("picture").getBoundingClientRect();
      const x = Math.max(r.left, p.left) + 30, y = Math.max(r.top, p.top) + 30; // a corner of the picture, far from the face
      document.getElementById("stage").dispatchEvent(new MouseEvent("click", { clientX: x, clientY: y, bubbles: true })); return 1; })()`);
    const tapped = await until("the tap to limit the search", `window.pulsescapePhone.snapshot().search?.pointed === true`, 5);
    expect(tapped, "a tap on the picture limits the search to that place");
    const notes = new Set();
    let again = false;
    for (let i = 0; i < 240 && !again; i++) { // up to a minute
      await wait(250);
      const now = JSON.parse(await evaluate(`JSON.stringify({ note: document.querySelector("#note .value").textContent, search: window.pulsescapePhone.snapshot().search, box: !!window.pulsescapePhone.snapshot().box })`));
      notes.add(now.note.replace(/ Showing the reading.*/, ""));
      again = !now.search?.pointed && now.box;
    }
    console.log("notes meanwhile:", [...notes].join(" | "));
    await shoot("5-found-again-after-a-tap-elsewhere");
    expect([...notes].some((n) => /Looking only where you tapped/.test(n)), "meanwhile the note says it looks only where the tap was");
    expect([...notes].some((n) => /Nothing where you tapped\. Looking everywhere as well/.test(n)), "after some seconds with nothing there, it says it looks everywhere as well");
    expect(again, "the face is found again elsewhere, and the pointing has ended by itself");
    expect(await evaluate(`document.getElementById("far-note").hidden`), "Setup no longer says a place is pointed at");
    await click("setup-key");
    await wait(500);
    await shoot("6-setup-over-far");
    expect(/blur/.test((await look()).blur), "Setup open: the picture behind it is blurred");
    await click("shot-near");
    await click("sheet-done");
    await wait(1200);
    const near = await look();
    expect(!near.far && near.views.join() === "mesh" && !near.loupeShown, "AT ARM'S LENGTH again: points and patches back, no loupe");
    const rects2 = await evaluate(RECTS);
    expect(rects0 === rects1 && rects1 === rects2, "the fixed parts did not move: before Start, starting, running, after Setup");
  }

  // Stop: the page starts afresh
  await click("stop");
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
