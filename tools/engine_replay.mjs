// Run the browser-side pulse maths (web/engine/) over a recording, in Node.
//
//   node tools/engine_replay.mjs <recording folder> [seconds between moments, default 5]
//
// It reads the recording's files directly (frames.bin: the phone's frame messages exactly as
// they arrived; events.jsonl: its other messages; meta.json: its hello), feeds them to the
// same LiveEngine the phone page runs, and prints one JSON line: what the phone's own display
// would have shown at each moment. `python -m pulsescape engine-check <recording>` runs this
// and compares it, moment by moment, with what the PC server works out from the same bytes
// (pulsescape/livecheck.py). Numbers only; a recording holds no video.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { LiveEngine } from "../web/engine/live.js";
import { decodeFrame } from "../web/engine/protocol.js";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
const folder = process.argv[2];
const everyS = Number(process.argv[3] ?? 5);
if (!folder || !existsSync(join(folder, "frames.bin"))) {
  console.error("usage: node tools/engine_replay.mjs <recording folder> [seconds between moments]");
  process.exit(2);
}

// The regions as this checkout defines them (the recording must have been made with the same ones).
const regions = JSON.parse(readFileSync(join(repo, "shared", "regions.json"), "utf8")).regions
  .map((region) => ({ side: region.side, centreY: region.centre[1] }));
const meta = JSON.parse(readFileSync(join(folder, "meta.json"), "utf8"));
const engine = new LiveEngine({ patches: (meta.patches?.patches ?? []).length || 3, regions });
engine.cameraMessage({ type: "hello", ...(meta.hello ?? {}) });

// Everything in the order it reached the server. Arrival times are nanoseconds since 1970:
// too big for a JavaScript number to hold exactly, hence BigInt.
const items = [];
const bin = readFileSync(join(folder, "frames.bin"));
const view = new DataView(bin.buffer, bin.byteOffset, bin.byteLength);
for (let o = 0; o + 12 <= bin.length;) {
  const length = view.getUint32(o, true);
  const at = view.getBigUint64(o + 4, true);
  if (o + 12 + length > bin.length) break; // a record cut off at the end (the server was stopped mid-write)
  items.push({ at, order: items.length, frame: bin.subarray(o + 12, o + 12 + length) });
  o += 12 + length;
}
const eventsFile = join(folder, "events.jsonl");
if (existsSync(eventsFile)) {
  for (const line of readFileSync(eventsFile, "utf8").split("\n")) {
    const stamp = /"t_received_ns":\s*(\d+)/.exec(line);
    if (!stamp) continue;
    let message;
    try {
      message = JSON.parse(line).message ?? {};
    } catch {
      continue;
    }
    items.push({ at: BigInt(stamp[1]), order: Number.MAX_SAFE_INTEGER, message });
  }
}
items.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.order - b.order)); // (at the same instant: frames before messages, as the server's merge)

const rows = [];
let t0 = null;
let nextAt = everyS;
let spent = 0;
for (const item of items) {
  if (item.message) {
    if (item.message.type === "camera_switch") engine.cameraMessage(item.message);
    continue;
  }
  let frame;
  try {
    frame = decodeFrame(item.frame);
  } catch {
    continue;
  }
  engine.add(frame);
  if (t0 === null) t0 = frame.timestampMs;
  const t = (frame.timestampMs - t0) / 1000.0;
  if (t < nextAt) continue;
  nextAt += everyS;
  const started = performance.now();
  const result = engine.update();
  spent += performance.now() - started;
  const face = result.series?.face ?? {};
  rows.push({
    t_s: Number(t.toFixed(1)), bpm: result.shown.bpm, shown: result.shown.word, why: result.shown.why, source: result.shown.source,
    status: result.status, problem: result.problem ?? null,
    window: { bpm: face.bpm ?? null, snr_db: face.snr_db ?? null },
    guess: result.guess, belief: result.belief,
  });
}
console.log(JSON.stringify({ rows, frames: items.filter((item) => item.frame).length, ms_per_update: rows.length ? spent / rows.length : null }));
