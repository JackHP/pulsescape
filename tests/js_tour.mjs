// Node check of the automatic run through the phone page's modes (web/phone/tour.js).
// Prints one JSON line for tests/test_tour.py.
import { DEFAULT_SECONDS, MESH_MODES, MODES, SETS, SHORTEST_SECONDS, Tour, modesFor, secondsFrom, setFrom } from "../web/phone/tour.js";
import { FEEDS, MeshFeed, USUAL_FEED, feedFrom } from "../web/phone/meshfeed.js";

const short = (modes) => modes.map((m) => `${m.view}/${m.maths ? "on" : "off"}`);

// A whole run, ticked once a second as the page does: which mode is switched to when.
const tour = new Tour(modesFor(), 20);
const before = { running: tour.running, finished: tour.finished, text: tour.text(0) };
const switches = [];
const texts = {};
for (let s = 0; s <= 90; s++) {
  const now = 5000 + s * 1000;
  const mode = tour.tick(now);
  if (mode) switches.push([s, mode.view, mode.maths, tour.finished]);
  if ([0, 7, 19, 20, 79, 80].includes(s)) texts[s] = tour.text(now);
}

// A late tick (the page was busy for a while): the modes still follow one another, none is skipped.
const late = new Tour(modesFor(), 10);
const lateSwitches = [];
for (const now of [0, 35000, 36000, 47000, 60000, 71000]) {
  const mode = late.tick(now);
  if (mode) lateSwitches.push([now / 1000, mode.view, mode.maths, late.finished]);
}

const none = new Tour([], 10);

// The second set of modes: the ways of giving the face mesh its picture (meshfeed.js).
const fed = (modes) => modes.map((m) => `${m.view}/${m.maths ? "on" : "off"}/${m.mesh}`);
const options = [null, "", "45", "mesh", "mesh,45", "45,mesh", "modes", "nonsense", "mesh,1"];

// MeshFeed with stand-ins: which model is asked, and with which picture.
const calls = [];
const model = (name) => ({ detectForVideo: (source, t) => { calls.push([name, source.kind, source.width ?? null, source.height ?? null, t]); return { name }; }, close() { calls.push([name, "closed"]); } });
const drawn = [];
const makeCanvas = () => ({ kind: "small", width: 0, height: 0, getContext() { const c = this; return { drawImage: (source, x, y, w, h) => drawn.push([source.kind, x, y, w, h, c.width, c.height]) }; } });
const tracker = { landmarker: model("gpu"), delegate: "GPU", makeCpu: async () => model("cpu") };
const feed = new MeshFeed({ tracker, video: { kind: "video" }, frameCanvas: { kind: "frame", width: 720, height: 1280 }, makeCanvas });
const beforePrepare = feed.detect("cpu", 720, 1280, 1).name; // no processor copy yet: the usual way (the camera picture)
const ready = await feed.prepare(["canvas", "video", "half", "cpu", "canvas", "bogus"]);
for (const [i, how] of ["canvas", "video", "half", "half", "cpu"].entries()) feed.detect(how, 720, 1280, 10 + i);
feed.close();
const onProcessor = new MeshFeed({ tracker: { ...tracker, delegate: "CPU" }, video: {}, frameCanvas: {} });
const failing = new MeshFeed({ tracker: { ...tracker, makeCpu: async () => { throw new Error("no"); } }, video: {}, frameCanvas: {} });
const warn = console.warn;
console.warn = () => {};
const readyFailing = await failing.prepare(FEEDS);
console.warn = warn;

console.log(JSON.stringify({
  all: short(MODES),
  names: MODES.map((m) => m.name),
  withoutRegions: short(modesFor({ regions: false })),
  withoutMaths: short(modesFor({ maths: false })),
  withoutBoth: short(modesFor({ regions: false, maths: false })),
  seconds: [null, undefined, "", "45", "1", "abc", "0", "600"].map((v) => secondsFrom(v)),
  defaults: [DEFAULT_SECONDS, SHORTEST_SECONDS],
  before, switches, texts,
  after: { running: tour.running, finished: tour.finished, text: tour.text(999999), tick: tour.tick(999999) },
  lateSwitches,
  none: { tick: none.tick(0), running: none.running },
  meshSet: fed(modesFor({}, MESH_MODES)),
  meshNames: MESH_MODES.map((m) => m.name),
  meshWithoutCpu: fed(modesFor({ meshes: ["canvas", "video", "half"] }, MESH_MODES)),
  meshOnlyUsual: fed(modesFor({ meshes: ["video"] }, MESH_MODES)),
  usualSetMeshes: modesFor({ meshes: ["video"] }).map((m) => m.mesh),
  sets: Object.keys(SETS),
  setOf: options.map((v) => setFrom(v)),
  secondsOf: options.map((v) => secondsFrom(v)),
  feeds: FEEDS,
  feedOf: [null, "video", "half", "cpu", "canvas", "gpu", ""].map((v) => feedFrom(v)),
  usualFeed: USUAL_FEED,
  feed: { beforePrepare, ready, calls, drawn, onProcessor: await onProcessor.prepare(FEEDS), readyFailing },
}));
