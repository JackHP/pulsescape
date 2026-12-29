// Keeps a copy of the phone page on the phone, so it opens and measures without the PC.
//
// This is a "service worker": a small script the browser keeps for this site and asks about
// every file the page wants. When the page is first opened from the PC it stores a copy of
// everything the page needs (the list below: the page, the pulse maths, the face model).
// From then on:
//   PC reachable   the file comes from the PC as before;
//   PC not there   the stored copy is used: the page works with the PC switched off.
// The phone's own pulse maths (web/engine/) then gives the heart rate; nothing is recorded,
// since recordings are made by the PC.
//
// The stored copy is always ONE whole version of the page. It used to be renewed file by
// file as the page loaded them, so if the PC went away half-way through a load after the
// code had changed, the copy held new files next to old ones, and such a mix need not work.
// Now: each time the page is opened from the PC, the PC is asked whether any file has changed
// (a cheap question: only each file's fingerprint, its "ETag", is fetched). If so, ALL files
// are fetched into a new store; only when every one has arrived is that store marked complete
// and the old one thrown away. A store without the mark is never used.
// (What can still happen: the PC goes away in the middle of ONE load of changed code. That
// load then gets some new files from the PC and old ones from the store, and may not work.
// Opening the page again mends it, since the store itself is whole: all old, or all new.)
//
// Limits: the copy belongs to the address the page was opened from (if the PC's address
// changes, open it from the PC once more), and iOS may delete it after some weeks without use.
// tests/test_engine_phone.py checks that the list matches the files in the folders;
// tests/test_phone_offline.py runs this script in a real browser.
const PREFIX = "pulsescape-phone-"; // every store this script ever made starts like this
const STORE = `${PREFIX}2-`; // + the time it was made
const MARK = "/phone/__complete__"; // written last: the store's fingerprints, and its sign of being whole
const WAIT_FOR_PC_MS = 1500; // with a stored copy at hand, wait this long for the PC before using it
const FILES = [
  "/phone/", "/phone/aim.js", "/phone/camera.js", "/phone/cost.js", "/phone/engine-worker.js", "/phone/farface.js", "/phone/keep.js", "/phone/local.js", "/phone/magnify.js",
  "/phone/main.js", "/phone/meshfeed.js", "/phone/motion.js", "/phone/next.html", "/phone/panel.js", "/phone/patches.js", "/phone/protocol.js", "/phone/pulseface.js",
  "/phone/pulsepaint.js", "/phone/regions.js", "/phone/startproblem.js", "/phone/tour.js", "/phone/tracker.js", "/phone/transport.js", "/phone/wakelock.js",
  "/phone/walk.html", "/phone/walk.js", // the walking page (the new look, the page to use)
  "/engine/believe.js", "/engine/clean.js", "/engine/filter_table.js", "/engine/filters.js", "/engine/live.js",
  "/engine/protocol.js", "/engine/resample.js", "/engine/track.js", "/engine/window.js",
  "/shared/patches.json", "/shared/regions.json",
  "/ui/flags.js", "/ui/numeral.js", "/ui/reading.js", "/ui/tokens.css", "/vendor/fonts/archivo.woff2", // the new look (next.html)
  "/vendor/mediapipe/vision_bundle.mjs", "/vendor/mediapipe/versions.json", "/vendor/mediapipe/face_landmarker.task",
  "/vendor/mediapipe/wasm/vision_wasm_internal.js", "/vendor/mediapipe/wasm/vision_wasm_internal.wasm",
];

/** The newest complete store: { name, cache, tags } or null. */
async function wholeStore() {
  const names = (await caches.keys()).filter((name) => name.startsWith(STORE)).sort().reverse();
  for (const name of names) {
    const cache = await caches.open(name);
    const mark = await cache.match(MARK);
    if (mark) return { name, cache, tags: (await mark.json().catch(() => ({}))).tags ?? [] };
  }
  return null;
}

let renewing = null; // one renewal at a time

/**
 * Bring the stored copy up to date with the PC, as a whole or not at all. Resolves to "same"
 * (nothing had changed), "renewed", or rejects (the PC did not give every file: the copy
 * stays as it was).
 */
function renew() {
  renewing ??= (async () => {
    // Each file's fingerprint, without its contents.
    const heads = await Promise.all(FILES.map((file) => fetch(file, { method: "HEAD", cache: "no-store" })));
    if (heads.some((response) => !response.ok)) throw new Error("the PC did not answer for every file");
    const tags = heads.map((response) => response.headers.get("etag"));
    const have = await wholeStore();
    if (have && tags.every(Boolean) && tags.length === have.tags.length && tags.every((tag, i) => tag === have.tags[i])) return "same";
    const name = STORE + String(Date.now()).padStart(15, "0");
    try {
      const cache = await caches.open(name);
      await cache.addAll(FILES.map((file) => new Request(file, { cache: "no-store" }))); // all of them, or an error
      await cache.put(MARK, new Response(JSON.stringify({ tags }), { headers: { "content-type": "application/json" } }));
    } catch (err) {
      await caches.delete(name);
      throw err;
    }
    // The new store is whole: older ones (and half-made ones) can go.
    const old = (await caches.keys()).filter((other) => other.startsWith(PREFIX) && other !== name);
    await Promise.all(old.map((other) => caches.delete(other)));
    return "renewed";
  })().finally(() => {
    renewing = null;
  });
  return renewing;
}

self.addEventListener("install", (event) => {
  // Store everything at once; if one file fails, nothing is kept and the next visit tries again.
  event.waitUntil(renew().then(() => self.skipWaiting()));
});

self.addEventListener("activate", (event) => {
  // Start serving pages that are already open.
  event.waitUntil(self.clients.claim());
});

// The pages themselves (the rest are their parts). Opening any one of them from the PC renews the
// copy, and says afresh whether the PC is there.
const PAGES = ["/phone/", "/phone/next.html", "/phone/walk.html"];

/** The stored name of a request: its path without the ?options, and "/phone/index.html" as "/phone/". */
function storedName(request) {
  const url = new URL(request.url);
  return url.pathname === "/phone/index.html" ? "/phone/" : url.pathname;
}

// Did the page itself have to come from the stored copy, the last time it was opened? Then its
// files come from the copy too, at once. Away from the Wi-Fi every request to the PC just hangs,
// and waiting for each file in turn made the page take many seconds to open (the files ask for
// one another, so the waits add up). It also keeps one opening of the page to one version.
let pcAway = false;

async function answer(event) {
  const request = event.request;
  const name = storedName(request);
  const stored = await (await wholeStore())?.cache.match(name);
  const page = PAGES.includes(name);
  if (stored && pcAway && !page) return stored;
  const fromPc = fetch(request);
  if (page) {
    // The page itself came from the PC: the PC is there, so see whether the copy needs renewing.
    // (Not awaited: the page does not wait for it. A failure leaves the copy as it was.)
    event.waitUntil(fromPc.then((response) => (response.ok ? renew() : null)).catch(() => {}));
  }
  if (!stored) return fromPc; // nothing stored: the PC or nothing
  const late = new Promise((resolve) => setTimeout(() => resolve(null), WAIT_FOR_PC_MS));
  const got = await Promise.race([fromPc.catch(() => null), late]); // null: the PC failed, or took too long
  if (page) pcAway = !got; // asked afresh every time a page is opened
  return got ?? stored;
}

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  // Only the page's own files; the PC's live data (/api/, /ws/) is never stored.
  if (event.request.method !== "GET" || url.origin !== self.location.origin || !FILES.includes(storedName(event.request))) return;
  event.respondWith(answer(event));
});

self.addEventListener("message", (event) => {
  // The page asks how much is stored, to say so on screen.
  if (event.data?.type !== "stored?") return;
  wholeStore()
    .then((store) => (store ? store.cache.keys() : []))
    .then((keys) => {
      const files = keys.filter((request) => new URL(request.url).pathname !== MARK).length;
      event.source?.postMessage({ type: "stored", files, needed: FILES.length });
    });
});
