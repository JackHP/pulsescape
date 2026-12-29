// Node check of the phone's keeping of a session for itself (web/phone/keep.js), with stand-ins
// for the phone's storage, the link to the PC and the PC. Prints one JSON line for
// tests/test_keep_phone.py, which also sends the chunks made here through the real intake.
import { Keeper, Outlet, describeKept, handOver, packChunk } from "../web/phone/keep.js";
import { encodeFrame } from "../web/phone/protocol.js";

/** The phone's storage, in memory: the same four calls as KeptStore. */
class MemoryStore {
  constructor() { this.rows = new Map(); this.chunks = new Map(); this.failAfter = Infinity; this.puts = 0; }
  async sessions() { return [...this.rows.values()].sort((a, b) => a.started_ms - b.started_ms); }
  async put(summary, seq, data) {
    if (++this.puts > this.failAfter) throw new Error("QuotaExceededError");
    this.chunks.set(`${summary.session}/${seq}`, data);
    this.rows.set(summary.session, summary);
  }
  async chunk(session, seq) { return this.chunks.get(`${session}/${seq}`) ?? null; }
  async remove(session) {
    this.rows.delete(session);
    for (const key of [...this.chunks.keys()]) if (key.startsWith(`${session}/`)) this.chunks.delete(key);
  }
}

const frame = (i) => encodeFrame({
  faceFound: true, frameIndex: i, presentedFrames: i + 1, tCallbackMs: 1000 + i * 33.4, tCaptureMs: 990 + i * 33.4,
  tMediaMs: i * 33.4, tSendMs: 1008 + i * 33.4, processingMs: 12.5, width: 720, height: 1280,
  landmarks: Float32Array.from({ length: 478 * 3 }, (_, k) => ((k * 7 + i) % 100) / 100), transform: null,
  patches: [0, 1, 2].map((p) => ({ r: 150 + p, g: 100 + Math.sin(i / 4), b: 90, clipped: 0, count: 4000 })),
  regions: [], motion: [],
});
const base64 = (buffer) => Buffer.from(buffer).toString("base64");

/** A stand-in for the link to the PC (PhoneLink's surface). */
function fakeLink(opensAt = null) {
  const link = {
    sticky: new Map(), sent: 0, dropped: 0, controls: [], frames: 0, connected: false, closed: false, open: false,
    hello: () => ({ type: "hello", session: "s", page: "phone" }),
    get isOpen() { return link.open; },
    connect() { link.connected = true; },
    close() { link.closed = true; link.open = false; },
    sendControl(m) { if (!link.open) return false; link.controls.push(m.type); return true; },
    setSticky(key, m) { link.sticky.set(key, m); link.sendControl(m); },
    sendFrame() { if (!link.open) { link.dropped++; return false; } link.sent++; link.frames++; return true; },
  };
  return link;
}

/** One session through an Outlet: 30 frames a second on a made-up clock; the PC answers at pcAtMs (or never). */
async function run({ seconds, pcAtMs = null, forceKeep = false, store = new MemoryStore(), session = "0d5c1b1e-js-keep-0001", failAfter = Infinity }) {
  let now = 0; // ms since the session began
  const wall = 1795750205000; // the phone's clock at that moment
  if (store) store.failAfter = failAfter;
  const link = fakeLink();
  const changes = [];
  const keeper = new Keeper({ store, session, clock: () => wall + now, onChange: (k) => changes.push(k.problem ?? k.summary.chunks) });
  const modes = [];
  const outlet = new Outlet(link, keeper, { forceKeep, now: () => now, onMode: (m) => modes.push([m, now]) });
  outlet.setSticky("early", { type: "motion", status: "on" }); // before the start: only noted, sent with the hello
  outlet.connect();
  const answers = {};
  for (let i = 0; i < seconds * 30; i++) {
    now = Math.round(i * 33.4);
    if (pcAtMs !== null && now >= pcAtMs && !link.closed) link.open = true;
    outlet.sendFrame(frame(i));
    if (i === 45) outlet.setSticky("camera_report", { type: "camera_report", attempts: [] });
    if (i === 60) answers.reference = outlet.sendControl({ type: "reference", t_ms: now, bpm: 72 });
  }
  await outlet.flush();
  return { outlet, keeper, link, store, modes, changes, answers };
}

const out = {};

// 1. No PC: after the wait the session is kept here, from its very first frame.
{
  const r = await run({ seconds: 5 });
  const summary = (await r.store.sessions())[0];
  out.noPc = {
    modes: r.modes, linkConnected: r.link.connected, linkClosed: r.link.closed, summary, changes: r.changes,
    sent: r.outlet.sent, dropped: r.outlet.dropped, referenceAnswer: r.answers.reference, isOpen: r.outlet.isOpen,
    chunks: await Promise.all(Array.from({ length: summary.chunks }, (_, n) => r.store.chunk(summary.session, n).then(base64))),
  };
}
// 2. The PC answers in time: everything goes there, nothing is kept.
{
  const r = await run({ seconds: 3, pcAtMs: 400 });
  out.withPc = { modes: r.modes, stored: (await r.store.sessions()).length, pcFrames: r.link.frames, lost: r.link.dropped,
    controls: r.link.controls, sent: r.outlet.sent, dropped: r.outlet.dropped, referenceAnswer: r.answers.reference, pending: r.keeper.pending.length };
}
// 3. ?keep=1: kept here without asking the PC, even though it would answer.
{
  const r = await run({ seconds: 2, pcAtMs: 0, forceKeep: true });
  out.forced = { modes: r.modes, linkConnected: r.link.connected, frames: (await r.store.sessions())[0].frames, pcFrames: r.link.frames };
}
// 4. The PC answers too late: the session stays on the phone to its end.
{
  const r = await run({ seconds: 4, pcAtMs: 2500 });
  out.latePc = { modes: r.modes, frames: (await r.store.sessions())[0].frames, pcFrames: r.link.frames };
}
// 5. The phone's storage fills up: keeping stops and says so; what was written stays whole.
{
  const r = await run({ seconds: 5, failAfter: 2 });
  const summary = (await r.store.sessions())[0];
  out.full = { problem: r.keeper.problem, summary, changes: r.changes, stillPending: r.keeper.pending.length };
}
// 6. No storage at all in this browser.
{
  const r = await run({ seconds: 2, store: null });
  out.noStorage = { modes: r.modes, problem: r.keeper.problem, sent: r.outlet.sent };
}

// 7. Handing over, to a stand-in PC that counts what it gets.
function fakePc({ forgetAfter = Infinity, failAt = null, already = null } = {}) {
  const pc = { have: new Map(), calls: [], made: [] };
  pc.fetch = async (url, init) => {
    const [, session, what] = url.match(/\/api\/kept\/([^/]+)\/([^/]+)$/);
    pc.calls.push(what);
    const reply = (status, body) => ({ ok: status < 300, status, json: async () => body });
    if (pc.calls.length === failAt) throw new TypeError("Load failed");
    if (pc.calls.length === forgetAfter) pc.have.clear(); // the PC was restarted
    const got = pc.have.get(session) ?? [];
    if (what === "finish") {
      const said = JSON.parse(init.body);
      if (!pc.have.has(session)) return reply(409, { expected: 0 });
      if (said.chunks !== got.length) return reply(409, { expected: got.length, error: "the counts differ" });
      pc.made.push([session, got.length, said.frames]);
      pc.have.delete(session);
      return reply(200, { recording: `rec-${pc.made.length}`, frames: said.frames });
    }
    const n = Number(what);
    if (n === 0 && already) return reply(200, { already, frames: 1 });
    if (n < got.length) return reply(200, { next: got.length });
    if (n > got.length) return reply(409, { expected: got.length });
    pc.have.set(session, [...got, init.body.byteLength]);
    return reply(200, { next: got.length + 1 });
  };
  return pc;
}
async function twoSessions() {
  const store = new MemoryStore();
  await run({ seconds: 3, store, session: "0d5c1b1e-js-keep-0001" });
  await run({ seconds: 2, store, session: "0d5c1b1e-js-keep-0002" });
  return store;
}
{
  const store = await twoSessions();
  const before = await store.sessions();
  const pc = fakePc();
  const progress = [];
  const result = await handOver(store, { fetchFn: pc.fetch, onProgress: (a, b) => progress.push([a, b]) });
  out.handOver = { described: describeKept(before), kept: before.map((s) => [s.chunks, s.frames]), result, made: pc.made,
    leftChunks: store.chunks.size, progressEnd: progress[progress.length - 1], progressSteps: progress.length };
}
{
  // The session still being made is not sent.
  const store = await twoSessions();
  const pc = fakePc();
  const result = await handOver(store, { fetchFn: pc.fetch, skip: "0d5c1b1e-js-keep-0002" });
  out.skipCurrent = { done: result.done.map((d) => d.session), left: result.left.length, onPhone: (await store.sessions()).map((s) => s.session) };
}
{
  // The PC goes away half-way: nothing is deleted that was not confirmed; a second try finishes it.
  const store = await twoSessions();
  const pc = fakePc({ failAt: 3 });
  const first = await handOver(store, { fetchFn: pc.fetch });
  const second = await handOver(store, { fetchFn: pc.fetch });
  out.interrupted = { first: { done: first.done.length, left: first.left.length, problem: first.problem },
    second: { done: second.done.length, left: second.left.length, problem: second.problem }, made: pc.made.map((m) => m.slice(1)) };
}
{
  // The PC is restarted half-way (it forgets): the phone begins that session again by itself.
  const store = await twoSessions();
  const pc = fakePc({ forgetAfter: 3 });
  const result = await handOver(store, { fetchFn: pc.fetch });
  out.restarted = { done: result.done.length, problem: result.problem, made: pc.made.map((m) => m.slice(1)), calls: pc.calls.slice(0, 6) };
}
{
  // Handed over before (only the answer got lost): deleted here, not sent again.
  const store = new MemoryStore();
  await run({ seconds: 2, store });
  const pc = fakePc({ already: "2026-01-02_12-30-05" });
  const result = await handOver(store, { fetchFn: pc.fetch });
  out.already = { done: result.done.map((d) => d.recording), calls: pc.calls, left: result.left.length };
}
{
  // A piece missing on the phone: said, and nothing is deleted.
  const store = new MemoryStore();
  await run({ seconds: 3, store });
  store.chunks.delete("0d5c1b1e-js-keep-0001/1");
  const result = await handOver(store, { fetchFn: fakePc().fetch });
  out.missing = { done: result.done.length, left: result.left.length, problem: result.problem };
}

out.packed = base64(packChunk([[2, 1.5, new TextEncoder().encode('{"type":"hello"}')], [1, 2.25, Uint8Array.from({ length: 200 }, (_, i) => i)], [1, 3, new Uint8Array(0)]]));
out.described = [describeKept([]), describeKept([{ started_ms: 0, last_ms: 45000, bytes: 9_400_000 }]),
  describeKept([{ started_ms: 0, last_ms: 200000, bytes: 30e6 }, { started_ms: 0, last_ms: 100000, bytes: 11e6 }])];
console.log(JSON.stringify(out));
