// Node check of the phone's own estimate: the worker (web/phone/engine-worker.js) and the
// page's side of it (web/phone/local.js). argv[2]: a recording folder (made-up face) whose
// frame messages are fed to the worker as the page would. Prints one JSON line for
// tests/test_engine_phone.py.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
const folder = process.argv[2];
const tick = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---- the worker, with the three things a browser gives a worker: self, postMessage, fetch
const posted = [];
const fetched = [];
globalThis.self = globalThis;
globalThis.postMessage = (message) => posted.push(message);
globalThis.fetch = async (url) => {
  fetched.push(url);
  return { ok: true, json: async () => JSON.parse(readFileSync(join(repo, "shared", "regions.json"), "utf8")) };
};
await import("../web/phone/engine-worker.js");
const send = (data) => self.onmessage({ data });

const frames = [];
const bin = readFileSync(join(folder, "frames.bin"));
const view = new DataView(bin.buffer, bin.byteOffset, bin.byteLength);
for (let o = 0; o + 12 <= bin.length;) {
  const length = view.getUint32(o, true);
  frames.push(bin.buffer.slice(bin.byteOffset + o + 12, bin.byteOffset + o + 12 + length));
  o += 12 + length;
}

send({ type: "frame", buffer: frames[0] }); // before "start": ignored
send({ type: "start", patches: 3, regions: true, hello: { type: "hello", camera: { facingMode: "user" } }, everyMs: 15 });
await tick(40);
const quiet = posted.filter((m) => m.type === "estimate").length; // no frames yet: nothing to say
for (const buffer of frames.slice(0, -1)) send({ type: "frame", buffer });
send({ type: "frame", buffer: frames[frames.length - 3] }); // a frame from a moment ago again: refused
send({ type: "frame", buffer: new ArrayBuffer(10) }); // not a frame message: refused
await tick(400);
const steady = posted.filter((m) => m.type === "estimate");
const idle = steady.length;
await tick(100); // no new frames: no new estimates
const afterIdle = posted.filter((m) => m.type === "estimate").length;
// The phone switches to the rear camera: another view, the estimate starts afresh.
send({ type: "camera", message: { type: "camera_switch", settings: { facingMode: "environment" } } });
send({ type: "frame", buffer: frames[frames.length - 1] });
await tick(200);
const fresh = posted.filter((m) => m.type === "estimate").slice(idle);

// ---- the page's side, with a stand-in for the browser's Worker
const { LocalEstimate, UPDATE_EVERY_MS } = await import("../web/phone/local.js");
class FakeWorker {
  constructor(url, options) {
    Object.assign(this, { url: String(url), options, messages: [], stopped: false });
    FakeWorker.last = this;
  }
  postMessage(message, transfer) {
    this.messages.push({ message, transferred: transfer?.length ?? 0 });
  }
  terminate() {
    this.stopped = true;
  }
}
const heard = [];
const problems = [];
globalThis.Worker = FakeWorker;
const local = new LocalEstimate({ onEstimate: (m) => heard.push(m), onProblem: (p) => problems.push(p) });
local.start({ patches: 3, regions: true, hello: { type: "hello" } });
const worker = FakeWorker.last;
const original = new Uint8Array([1, 2, 3, 4]).buffer;
local.frame(original);
local.camera({ type: "camera_switch" });
worker.onmessage({ data: { type: "estimate", estimate: { type: "estimate", bpm: 71.5 }, update_ms: 60, t_frame_ms: 5 } });
const afterEstimate = { latest: local.latest?.message, updateMs: local.updateMs };
worker.onmessage({ data: { type: "failed", error: "no regions" } });
local.frame(original); // after a failure: harmless
delete globalThis.Worker; // a browser without workers
const without = new LocalEstimate({ onProblem: (p) => problems.push(p) });
without.start({ patches: 3, regions: true, hello: {} });
without.frame(original);

console.log(JSON.stringify({
  worker: {
    first: posted[0], fetched, quiet, estimates: steady.length, last: steady[steady.length - 1], afterIdle: afterIdle - idle,
    fresh: fresh[fresh.length - 1] ?? null,
  },
  page: {
    url: worker.url.split("/").slice(-2).join("/"), options: worker.options, start: worker.messages[0].message, everyMs: UPDATE_EVERY_MS,
    frame: { type: worker.messages[1].message.type, bytes: Array.from(new Uint8Array(worker.messages[1].message.buffer)),
             isCopy: worker.messages[1].message.buffer !== original, transferred: worker.messages[1].transferred,
             originalStillWhole: original.byteLength },
    camera: worker.messages[2].message, heard: heard.length, afterEstimate, problems, stopped: worker.stopped,
    messagesAfterFailure: worker.messages.length, withoutWorkers: without.problem !== null,
  },
}));
process.exit(0); // (the worker's timer would keep Node alive)
