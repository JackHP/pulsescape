// A session kept on the phone, for when there is no PC in reach (outdoors, no Wi-Fi).
//
// Normally every frame's numbers go to the PC, which records them. Without a PC the page still
// measures (its own pulse maths, local.js), but until now nothing was recorded. This file keeps
// what would have been sent: the very same frame messages and control messages, in the
// browser's own storage on this phone (IndexedDB: a small database every site gets, private to
// it). Numbers only, never video, as always. Back in reach of the PC, "Send to the PC" hands the
// sessions over, and the PC writes them out as ordinary recordings (pulsescape/sources/kept.py,
// which also describes the format). The phone's copy is deleted only once the PC has confirmed
// that the whole session arrived.
//
// Three parts:
//   KeptStore   the storage: sessions, and their pieces ("chunks", about a second each);
//   Keeper      one session being kept: collects records, writes a chunk about once a second;
//   Outlet      stands where the link to the PC stood: every message goes to the PC or to the
//               Keeper. Which one is decided once per session, at its first frames: the PC if it
//               has answered by then, otherwise this phone (?keep=1: this phone, without asking
//               the PC).
//   handOver    sends the kept sessions to the PC.
//
// What can be lost: the browser writes a chunk about once a second, so if the page is closed or
// the phone locks, at most the last second is missing. Safari may clear a site's storage after
// some weeks without a visit: hand over soon.

const DB_NAME = "pulsescape-kept";
const MAGIC = [0x50, 0x53, 0x4b, 0x31]; // "PSK1"
const FRAME = 1;
const CONTROL = 2;
const HEADER_BYTES = 13; // u8 kind, u32 length, f64 phone clock in ms
const CHUNK_EVERY_MS = 1000;
const WAIT_FOR_PC_MS = 1500; // how long the PC gets to answer before the session is kept here

/** Records [kind, clock ms, Uint8Array] as one chunk (the format in pulsescape/sources/kept.py). */
export function packChunk(records) {
  let size = MAGIC.length;
  for (const [, , payload] of records) size += HEADER_BYTES + payload.byteLength;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(MAGIC, 0);
  let at = MAGIC.length;
  for (const [kind, tMs, payload] of records) {
    view.setUint8(at, kind);
    view.setUint32(at + 1, payload.byteLength, true);
    view.setFloat64(at + 5, tMs, true);
    out.set(payload, at + HEADER_BYTES);
    at += HEADER_BYTES + payload.byteLength;
  }
  return out.buffer;
}

const request = (r) => new Promise((resolve, reject) => {
  r.onsuccess = () => resolve(r.result);
  r.onerror = () => reject(r.error);
});
const settled = (tx) => new Promise((resolve, reject) => {
  tx.oncomplete = () => resolve();
  tx.onerror = tx.onabort = () => reject(tx.error ?? new Error("the phone's storage refused"));
});

/** The storage on this phone. Resolves to null where the browser has none (or refuses it). */
export async function openKeptStore(idb = globalThis.indexedDB) {
  if (!idb) return null;
  try {
    const open = idb.open(DB_NAME, 1);
    open.onupgradeneeded = () => {
      open.result.createObjectStore("sessions", { keyPath: "session" });
      open.result.createObjectStore("chunks", { keyPath: ["session", "seq"] });
    };
    return new KeptStore(await request(open));
  } catch {
    return null;
  }
}

export class KeptStore {
  constructor(db) {
    this.db = db;
  }

  /** Every kept session: { session, started_ms, last_ms, chunks, frames, bytes }, oldest first. */
  async sessions() {
    const all = await request(this.db.transaction("sessions").objectStore("sessions").getAll());
    return all.sort((a, b) => a.started_ms - b.started_ms);
  }

  /** One more chunk and the session's new summary, together or not at all. */
  put(summary, seq, data) {
    const tx = this.db.transaction(["sessions", "chunks"], "readwrite");
    tx.objectStore("chunks").put({ session: summary.session, seq, data });
    tx.objectStore("sessions").put(summary);
    return settled(tx);
  }

  async chunk(session, seq) {
    const row = await request(this.db.transaction("chunks").objectStore("chunks").get([session, seq]));
    return row?.data ?? null;
  }

  remove(session) {
    const tx = this.db.transaction(["sessions", "chunks"], "readwrite");
    tx.objectStore("sessions").delete(session);
    tx.objectStore("chunks").delete(IDBKeyRange.bound([session, 0], [session, Infinity]));
    return settled(tx);
  }
}

export class Keeper {
  /**
   * store: a KeptStore (or anything with its put()); session: this page load's id.
   * Until commit() nothing is written: the records wait in memory (the first second or two,
   * while it is not yet known whether the PC is there). discard() forgets them.
   */
  constructor({ store, session, clock = () => Date.now(), everyMs = CHUNK_EVERY_MS, onChange = null }) {
    this.store = store;
    this.session = session;
    this.clock = clock;
    this.everyMs = everyMs;
    this.onChange = onChange; // called after each chunk written, and when writing fails
    this.pending = [];
    this.committed = false;
    this.problem = null; // why keeping stopped (storage full, ...), or null
    this.summary = { session, started_ms: null, last_ms: null, chunks: 0, frames: 0, bytes: 0 };
    this.lastFlush = null;
    this.tail = Promise.resolve(); // chunks are written one after the other, in order
    this.encoder = new TextEncoder();
  }

  frame(buffer) {
    this._add(FRAME, new Uint8Array(buffer));
  }

  control(message) {
    this._add(CONTROL, this.encoder.encode(JSON.stringify(message)));
  }

  _add(kind, payload) {
    if (this.problem || !this.store) return;
    const now = this.clock();
    this.pending.push([kind, now, payload]);
    this.lastFlush ??= now;
    if (this.committed && now - this.lastFlush >= this.everyMs) this.flush();
  }

  /** From now on, write to the phone's storage. */
  commit() {
    this.committed = true;
    if (!this.store) this.problem = "this browser has no storage for it";
  }

  discard() {
    this.pending = [];
    this.store = null;
  }

  /** Write what has gathered as one chunk. Returns when it (and every chunk before it) is stored. */
  flush() {
    if (!this.committed || this.problem || !this.pending.length) return this.tail;
    const records = this.pending;
    this.pending = [];
    this.lastFlush = this.clock();
    this.tail = this.tail.then(async () => {
      if (this.problem) return;
      const data = packChunk(records);
      const s = this.summary;
      const next = {
        session: s.session,
        started_ms: s.started_ms ?? records[0][1],
        last_ms: records[records.length - 1][1],
        chunks: s.chunks + 1,
        frames: s.frames + records.filter((r) => r[0] === FRAME).length,
        bytes: s.bytes + data.byteLength,
      };
      try {
        await this.store.put(next, s.chunks, data);
        this.summary = next;
      } catch (err) {
        // Storage full or refused: stop keeping. What was written so far stays whole.
        this.problem = String(err?.message ?? err?.name ?? err);
        this.pending = [];
      }
      this.onChange?.(this);
    });
    return this.tail;
  }
}

/**
 * Where the page's messages go: the PC (through `link`, a PhoneLink) or the phone's own storage
 * (through `keeper`). Has the PhoneLink's methods, so the page talks to it as it did to the link.
 */
export class Outlet {
  constructor(link, keeper, { forceKeep = false, waitMs = WAIT_FOR_PC_MS, now = () => performance.now(), onMode = null } = {}) {
    this.link = link;
    this.keeper = keeper;
    this.forceKeep = forceKeep;
    this.waitMs = waitMs;
    this.now = now;
    this.onMode = onMode;
    this.mode = "undecided"; // then "pc" or "phone", for the rest of the session
    this.since = null;
  }

  get isOpen() {
    return this.mode !== "phone" && this.link.isOpen;
  }

  get sent() {
    return this.mode === "phone" ? this.keeper.summary.frames + this.keeper.pending.filter((r) => r[0] === FRAME).length : this.link.sent;
  }

  get dropped() {
    return this.mode === "phone" ? 0 : this.link.dropped;
  }

  /** Begin: ask for the PC (unless told to keep), and give the keeper what every session starts with. */
  connect() {
    this.since = this.now();
    this.keeper.control(this.link.hello());
    for (const message of this.link.sticky.values()) this.keeper.control(message);
    if (this.forceKeep) this._decide("phone");
    else this.link.connect();
  }

  _decide(mode) {
    this.mode = mode;
    if (mode === "phone") {
      this.link.close(); // no more asking for the PC in this session
      this.keeper.commit();
    } else {
      this.keeper.discard();
    }
    this.onMode?.(mode);
  }

  sendControl(message) {
    if (this.since === null) return false; // not begun
    if (this.mode === "pc") return this.link.sendControl(message);
    this.keeper.control(message);
    if (this.mode === "undecided") this.link.sendControl(message);
    return true;
  }

  setSticky(key, message) {
    if (this.since === null || this.mode !== "phone") this.link.setSticky(key, message); // (before connect(): only noted)
    if (this.since !== null && this.mode !== "pc") this.keeper.control(message);
  }

  sendFrame(buffer) {
    if (this.mode === "undecided") {
      if (this.link.isOpen) this._decide("pc");
      else if (this.now() - this.since >= this.waitMs) this._decide("phone");
    }
    if (this.mode === "pc") return this.link.sendFrame(buffer);
    this.keeper.frame(buffer);
    if (this.mode === "undecided") this.link.sendFrame(buffer); // (not open: counted as lost there, as before)
    return true;
  }

  /** The page is being hidden or closed: write what has gathered. */
  flush() {
    return this.mode === "phone" ? this.keeper.flush() : Promise.resolve();
  }

  close() {
    this.link.close();
    this.keeper.discard();
  }
}

const PC_ANSWER_MS = 20000;
/** One request to the PC, given up after 20 s: away from the Wi-Fi a request can otherwise hang for minutes. */
function askPc(url, init) {
  return fetch(url, { ...init, signal: AbortSignal.timeout?.(PC_ANSWER_MS) }).catch((err) => {
    throw new Error(err?.name === "TimeoutError" ? "the PC did not answer" : "the PC could not be reached");
  });
}

/**
 * Send every kept session (except `skip`, the one still being made) to the PC. Returns
 * { done: [{ session, recording, frames }], left: sessions still on the phone, problem: text or null }.
 * A session is deleted here only after the PC has named the recording it made of it.
 */
export async function handOver(store, { fetchFn = askPc, base = "", skip = null, onProgress = null } = {}) {
  const done = [];
  let problem = null;
  const sessions = (await store.sessions()).filter((s) => s.session !== skip);
  const total = sessions.reduce((sum, s) => sum + s.chunks, 0);
  let sentChunks = 0;
  // One session: its chunks in order, then "finish". Resolves to the recording's name on the PC,
  // or to null if the PC had forgotten the session in between (it was restarted): then again.
  const sendSession = async (s) => {
    let seq = 0;
    while (seq < s.chunks) {
      const data = await store.chunk(s.session, seq);
      if (!data) throw new Error(`a piece of a kept session is missing on the phone (${seq + 1} of ${s.chunks})`);
      const response = await fetchFn(`${base}/api/kept/${s.session}/${seq}`, {
        method: "POST", body: data, headers: { "content-type": "application/octet-stream" } });
      const answer = await response.json().catch(() => ({}));
      if (response.status === 409 && Number.isInteger(answer.expected) && answer.expected < seq) return null;
      if (!response.ok) throw new Error(answer.error ?? `the PC answered ${response.status}`);
      if (answer.already) return answer.already; // handed over before; only the answer got lost
      seq = Math.max(seq + 1, answer.next ?? 0);
      sentChunks = Math.min(total, sentChunks + 1);
      onProgress?.(sentChunks, total);
    }
    const response = await fetchFn(`${base}/api/kept/${s.session}/finish`, {
      method: "POST", body: JSON.stringify({ frames: s.frames, chunks: s.chunks }), headers: { "content-type": "application/json" } });
    const answer = await response.json().catch(() => ({}));
    if (response.status === 409 && answer.expected === 0 && s.chunks > 0) return null;
    if (!response.ok || !answer.recording) throw new Error(answer.error ?? `the PC answered ${response.status}`);
    return answer.recording;
  };
  try {
    for (const s of sessions) {
      let recording = null;
      for (let attempt = 0; attempt < 3 && !recording; attempt++) recording = await sendSession(s);
      if (!recording) throw new Error("the PC kept forgetting the session: try again");
      await store.remove(s.session);
      done.push({ session: s.session, recording, frames: s.frames });
    }
  } catch (err) {
    problem = String(err?.message ?? err);
  }
  return { done, left: (await store.sessions()).filter((s) => s.session !== skip), problem };
}

/** "3 recordings, 4 min, 41 MB" for a list of kept sessions. */
export function describeKept(sessions) {
  const seconds = sessions.reduce((sum, s) => sum + Math.max(0, (s.last_ms - s.started_ms) / 1000), 0);
  const megabytes = sessions.reduce((sum, s) => sum + s.bytes, 0) / 1e6;
  const length = seconds >= 90 ? `${Math.round(seconds / 60)} min` : `${Math.round(seconds)} s`;
  return `${sessions.length} recording${sessions.length === 1 ? "" : "s"}, ${length}, ${megabytes < 10 ? megabytes.toFixed(1) : Math.round(megabytes)} MB`;
}
