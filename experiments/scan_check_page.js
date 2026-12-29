// The part of experiments/scan_check.mjs that runs INSIDE the viewer page (headless browser).
// scan_check.mjs wraps this text in an async function and evaluates it there; window.__portrait
// is the picture of a face as a data: address. It returns a summary as JSON text.
//
// 1. Make a stand-in for a 3D scan from the picture: the face finder's own 468 points on it,
//    pushed out into a relief by the finder's depths, the photo wrapped on; a plain slab behind
//    it (what a real scan has behind the face); all of it turned any which way and in metres.
//    Every point of the relief knows which mask triangle it came from: the truth to check against.
// 2. Write that as a real .glb file and hand it to the page's own "Add a 3D scan" control.
// 3. Press the page's own buttons: Find my face, Looks right: save.
// 4. Read the saved fit back from the server and check it against the truth.

const say = (text) => console.log(`[scan_check] ${text}`);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(what, test, seconds = 120) {
  const t0 = performance.now();
  for (;;) {
    const v = test();
    if (v) return v;
    if (performance.now() - t0 > seconds * 1000) throw new Error(`timed out waiting for ${what}; the page says: ${document.getElementById("scannote")?.textContent}`);
    await wait(100);
  }
}
const button = (label) => [...document.querySelectorAll("#scanactions button")].find((b) => b.textContent.startsWith(label));
const noteText = () => document.getElementById("scannote").textContent;

const face3d = await import("/viewer/face3d.js");
const scanface = await import("/viewer/scanface.js");
const { mat3 } = scanface;

// ---- 1. the stand-in scan -------------------------------------------------------------------

const img = new Image();
img.src = window.__portrait;
await img.decode();
const vision = await import("/vendor/mediapipe/vision_bundle.mjs");
const fileset = await vision.FilesetResolver.forVisionTasks("/vendor/mediapipe/wasm");
const landmarker = await vision.FaceLandmarker.createFromOptions(fileset, {
  baseOptions: { modelAssetPath: "/vendor/mediapipe/face_landmarker.task", delegate: "GPU" },
  runningMode: "IMAGE",
  numFaces: 1,
});
const pic = document.createElement("canvas");
pic.width = img.naturalWidth;
pic.height = img.naturalHeight;
pic.getContext("2d").drawImage(img, 0, 0);
const marks = landmarker.detect(pic).faceLandmarks?.[0];
if (!marks) throw new Error("no face found in the picture itself");
landmarker.close();

const obj = face3d.parseObj(await (await fetch("/shared/canonical_face_model.obj")).text());
const regionsJson = await (await fetch("/shared/regions.json")).json();
const owner = face3d.triangleRegions(obj.triangles, regionsJson.regions);

// The picture's width in metres, so that the face is 15 cm wide.
const xs = marks.slice(0, 468).map((m) => m.x);
const faceShare = Math.max(...xs) - Math.min(...xs);
const W = 0.15 / faceShare;
const H = (W * pic.height) / pic.width;
// Relief: x right, y up, z towards the camera (MediaPipe's z: smaller = nearer, in units of the picture's width).
let points = marks.slice(0, 468).map((m) => [(m.x - 0.5) * W, -(m.y - 0.5) * H, -m.z * W]);
let uvs = marks.slice(0, 468).map((m) => [m.x, m.y]);
let tris = [];
let truth = []; // per triangle: the mask triangle it is part of
for (let t = 0; t < obj.triangles.length / 3; t++) {
  tris.push([obj.triangles[3 * t], obj.triangles[3 * t + 1], obj.triangles[3 * t + 2]]);
  truth.push(t);
}
// Cut every triangle into four, twice: a scan has many more points than the mask.
for (let round = 0; round < 2; round++) {
  const mid = new Map();
  const middle = (a, b) => {
    const key = a < b ? `${a},${b}` : `${b},${a}`;
    if (!mid.has(key)) {
      mid.set(key, points.length);
      points.push(points[a].map((v, k) => (v + points[b][k]) / 2));
      uvs.push(uvs[a].map((v, k) => (v + uvs[b][k]) / 2));
    }
    return mid.get(key);
  };
  const nextTris = [], nextTruth = [];
  tris.forEach(([a, b, c], i) => {
    const [ab, bc, ca] = [middle(a, b), middle(b, c), middle(c, a)];
    nextTris.push([a, ab, ca], [ab, b, bc], [ca, bc, c], [ab, bc, ca]);
    nextTruth.push(truth[i], truth[i], truth[i], truth[i]);
  });
  tris = nextTris;
  truth = nextTruth;
}
const reliefPoints = points.length;
// Per relief point: the regions of the mask triangles it is part of (a point on a border has several).
const pointRegions = Array.from({ length: reliefPoints }, () => new Set());
tris.forEach((tri, i) => tri.forEach((v) => pointRegions[v].add(owner[truth[i]])));
// The slab behind: 12 cm behind the farthest point of the face, the whole picture wide, plain (one corner's colour).
const back = Math.min(...points.map((p) => p[2])) - 0.12;
const N = 24;
const slab0 = points.length;
for (let j = 0; j <= N; j++) for (let i = 0; i <= N; i++) {
  points.push([(i / N - 0.5) * W * 1.2, (j / N - 0.5) * H * 1.2, back]);
  uvs.push([0.01, 0.01]);
}
for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
  const a = slab0 + j * (N + 1) + i;
  tris.push([a, a + 1, a + N + 2], [a, a + N + 2, a + N + 1]);
}
// Any which way, somewhere else, still in metres.
const TURN = mat3.mul(mat3.turn(0.35, 2.6), mat3.turn(-0.25, 0.5));
const SHIFT = [3.1, 0.8, -2.2];
const inScan = points.map((p) => mat3.apply(TURN, p).map((v, k) => v + SHIFT[k]));

// ---- 2. as a .glb file, through the page's own control ------------------------------------------

function writeGlb(positions, uv, index, jpeg) {
  const parts = [new Uint8Array(index.buffer), new Uint8Array(positions.buffer), new Uint8Array(uv.buffer), jpeg];
  const views = [];
  let offset = 0;
  for (const part of parts) {
    views.push({ buffer: 0, byteOffset: offset, byteLength: part.byteLength });
    offset += part.byteLength + ((4 - (part.byteLength % 4)) % 4);
  }
  views[0].target = 34963;
  views[1].target = 34962;
  views[2].target = 34962;
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < positions.length; i++) {
    lo[i % 3] = Math.min(lo[i % 3], positions[i]);
    hi[i % 3] = Math.max(hi[i % 3], positions[i]);
  }
  const json = {
    asset: { version: "2.0", generator: "pulsescape scan_check (a stand-in, not a real scan)" },
    scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 1, TEXCOORD_0: 2 }, indices: 0, material: 0 }] }],
    materials: [{ pbrMetallicRoughness: { baseColorTexture: { index: 0 }, metallicFactor: 0, roughnessFactor: 1 } }],
    textures: [{ source: 0, sampler: 0 }], samplers: [{ magFilter: 9729, minFilter: 9729 }],
    images: [{ bufferView: 3, mimeType: "image/jpeg" }],
    accessors: [
      { bufferView: 0, componentType: 5125, count: index.length, type: "SCALAR" },
      { bufferView: 1, componentType: 5126, count: positions.length / 3, type: "VEC3", min: lo, max: hi },
      { bufferView: 2, componentType: 5126, count: uv.length / 2, type: "VEC2" },
    ],
    bufferViews: views, buffers: [{ byteLength: offset }],
  };
  let text = new TextEncoder().encode(JSON.stringify(json));
  const padded = new Uint8Array(text.length + ((4 - (text.length % 4)) % 4)).fill(32);
  padded.set(text);
  const total = 12 + 8 + padded.length + 8 + offset;
  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer);
  out.set([0x67, 0x6c, 0x54, 0x46]); // "glTF"
  dv.setUint32(4, 2, true);
  dv.setUint32(8, total, true);
  dv.setUint32(12, padded.length, true);
  out.set([0x4a, 0x53, 0x4f, 0x4e], 16); // "JSON"
  out.set(padded, 20);
  const bin = 20 + padded.length;
  dv.setUint32(bin, offset, true);
  out.set([0x42, 0x49, 0x4e, 0x00], bin + 4); // "BIN"
  parts.forEach((part, i) => out.set(part, bin + 8 + views[i].byteOffset));
  return out;
}
const jpeg = new Uint8Array(await (await fetch(window.__portrait)).arrayBuffer());
const glb = writeGlb(Float32Array.from(inScan.flat()), Float32Array.from(uvs.flat()), Uint32Array.from(tris.flat()), jpeg);
say(`stand-in scan: ${reliefPoints} points of face, ${points.length - reliefPoints} behind it, ${tris.length} triangles, ${(glb.length / 1e6).toFixed(2)} MB`);

await until("the Shape controls", () => document.getElementById("shapesel") && document.getElementById("stagemsg")?.hidden !== false && document.querySelector("#shapesel option"));
await wait(500);
const input = document.getElementById("scanfile");
const transfer = new DataTransfer();
transfer.items.add(new File([glb], "stand-in.glb"));
input.files = transfer.files;
input.dispatchEvent(new Event("change"));
await until("the scan to be read (unmatched)", () => button("Find my face"));
const name = document.getElementById("shapesel").value;
const out = { name, unmatchedNote: noteText(), shots: [] };
window.__shot = "unmatched";
await wait(600);

// ---- 3. the page's own buttons ---------------------------------------------------------------------

// First the by-hand way, clicking six times on one spot: it must run, and must be refused (one spot is no face).
button("Click six points").click();
await until("the first point to be asked for", () => /1 of 6/.test(noteText()));
const stage = document.getElementById("face3d");
const box = stage.getBoundingClientRect();
for (let i = 0; i < 6; i++) {
  for (const type of ["pointerdown", "pointerup"]) {
    stage.dispatchEvent(new PointerEvent(type, { clientX: box.left + box.width / 2, clientY: box.top + box.height / 2, bubbles: true }));
  }
  await wait(60);
}
await until("six clicks on one spot to be refused", () => button("Find my face") && /did not work/.test(noteText()), 20);
out.sixClicksOnOneSpot = noteText();

const t0 = performance.now();
button("Find my face").click();
await until("the face to be found", () => button("Looks right") || (button("Find my face") && /Not found|could not run/.test(noteText())));
out.findSeconds = (performance.now() - t0) / 1000;
out.checkNote = noteText();
if (!button("Looks right")) return JSON.stringify({ ...out, failed: "the face was not found" });
window.__shot = "check";
await wait(600);
button("Looks right").click();
await until("the fit to be saved", () => button("Match it again"));
out.readyNote = noteText();

// ---- 4. against the truth ------------------------------------------------------------------------------

const fit = await (await fetch(`/api/scans/${name}/fit`)).json();
out.fit = { method: fit.method, residual_cm: fit.residual_cm, scale: fit.scale, saved_at: fit.saved_at };
out.scaleShouldBe = 100; // the scan is in metres, the fit in cm
const q = scanface.applyFit(Float32Array.from(inScan.flat()), fit);
const cut = scanface.cutToMask(q, Float32Array.from(fit.landmarks.flat()), obj.triangles);
let inFace = 0, rightRegion = 0, measured = 0, slabKept = 0;
for (let v = 0; v < reliefPoints; v++) {
  if (cut.tri[v] < 0) continue;
  inFace++;
  if (![...pointRegions[v]].some((k) => k >= 0)) continue; // not measured skin (eyes, lips, edge)
  measured++;
  if (pointRegions[v].has(owner[cut.tri[v]])) rightRegion++;
}
for (let v = reliefPoints; v < points.length; v++) if (cut.tri[v] >= 0) slabKept++;
out.reliefPoints = reliefPoints;
out.keptAsFace = inFace;
out.measuredSkinPoints = measured;
out.inTheirOwnRegion = rightRegion;
out.slabPointsKept = slabKept;
// How far a fit's mesh points are from where the relief's own mesh points went (cm). The relief's
// points are the finder's opinion on the PHOTO; the fit's are its opinion on a picture of the
// relief from another side. Two opinions of one finder differ by a few mm (more on the face's
// outline); a mistake in the arithmetic would show as a shift of them all (bias) or far more.
const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
function offBy(f) {
  const own = scanface.applyFit(Float32Array.from(inScan.slice(0, 468).flat()), f);
  const dx = [], dy = [], dz = [], d = [];
  for (let i = 0; i < 468; i++) {
    dx.push(f.landmarks[i][0] - own[3 * i]);
    dy.push(f.landmarks[i][1] - own[3 * i + 1]);
    dz.push(Math.abs(f.landmarks[i][2] - own[3 * i + 2]));
    d.push(Math.hypot(dx[i], dy[i]));
  }
  const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
  return { median: median(d), worst: Math.max(...d), biasX: mean(dx), biasY: mean(dy), depthMedian: median(dz) };
}
out.meshPointsOffCm = offBy(fit);
// Face-on: the relief's own "towards the camera" direction should come out near "towards the viewer"
// (not exactly: the person in the photo need not look straight into the camera).
const forwards = mat3.apply(fit.rotation, mat3.apply(TURN, [0, 0, 1]));
out.faceOnDegreesOff = (Math.acos(Math.min(1, forwards[2])) * 180) / Math.PI;

// ---- 5. the other two ways to a fit: "from this view" and six clicks -----------------------------------------

const THREE = await import("three");
const { createFinder, CLICK_POINTS } = await import("/viewer/scanfit.js");
const pieces = await scanface.readGlb(THREE, `/api/scans/${name}/scan.glb`);
out.glb = { pieces: pieces.length, points: pieces[0].positions.length / 3, hasPhoto: !!pieces[0].texture, hasUv: !!pieces[0].uv };
const finder = await createFinder(THREE, pieces, obj.vertices);
// A view some 25 degrees off the photo's own: view = turn x (scan - origin), so the photo's view is TURN's inverse.
const oblique = mat3.mul(mat3.turn(0.15, 0.4), mat3.t(TURN));
const fromView = await finder.find({ start: oblique });
out.fromThisView = fromView.error ? { error: fromView.error } : { method: fromView.method, residual_cm: fromView.residual_cm, off: offBy(fromView) };
const away = await finder.find({ start: mat3.mul(mat3.turn(0, Math.PI), mat3.t(TURN)) }); // from behind: no face there
out.fromBehind = away.error ?? "a face was found from behind (?)";
const clicks = CLICK_POINTS.map((c) => ({ index: c.index, point: inScan[c.index] }));
const clicked = finder.fromClicks(clicks);
out.sixClicks = clicked.error ? { error: clicked.error } : { method: clicked.method, residual_cm: clicked.residual_cm, off: offBy(clicked) };
const byHand = finder.fromClicks(clicks, { tryFinder: false }); // as if the finder saw nothing: the generic face laid on
out.sixClicksAlone = byHand.error ? { error: byHand.error } : { method: byHand.method, residual_cm: byHand.residual_cm, hits: byHand.hits, off: offBy(byHand) };
out.swappedClicks = finder.fromClicks(clicks.map((c, i) => ({ ...c, point: clicks[[0, 2, 1, 4, 3, 5][i]].point }))).error ?? "accepted (?)";
finder.dispose();
return JSON.stringify(out);
