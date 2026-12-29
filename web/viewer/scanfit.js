// Finding the face on a 3D scan (once per scan).
//
// The pulse map lives on the face mesh's 468 points. To paint it on a scan
// we must know where those points lie on the scan's surface. The trick: the
// face finder the phone uses (MediaPipe) places its points on a PICTURE of a
// face. So we make pictures of the scan:
//
//   1. Draw the scan from some side, flat-on (no perspective, like a face
//      seen from far away through a long lens), in its own photo colours.
//   2. Let the face finder look at that picture. If it sees a face, it
//      gives the 468 points' places in the picture.
//   3. Draw the same view once more, but with every dot of the picture
//      holding "how far away is the surface here" instead of a colour. Read
//      under each of the 468 points: now each point has a place in 3D, on
//      the scan's surface.
//   4. scanface.js fitFromView() turns that into the fit: how the scan must
//      be turned, sized and shifted to face forwards in centimetres.
//   5. Look again from exactly the front, closer in, and repeat: the finder
//      is most exact on a face that looks straight at it and fills the picture.
//
// Nobody has to say which way the scan faces: views all the way round are
// tried (and lying on its back, for files with another "up"). If no view
// shows the finder a face, the page offers "from this view" (you turn the
// scan to face you first) and, last, six clicks on the scan (fromClicks()).
//
// Nothing here leaves the browser: the pictures are drawn and read on this PC.

import { LANDMARKS, boundsOf, canonicalPoints, fitFromView, fitProblem, mat3, similarity } from "./scanface.js";

const MEDIAPIPE = "/vendor/mediapipe";
const SIZE = 768; // the pictures of the scan are SIZE x SIZE dots
const FACE_FILLS = 0.62; // closer in, the face spans this much of the picture
const ROUNDS = 3; // looks from the front after the first sighting

/** The six points asked for when matching by hand: mesh point number and how to say it. */
export const CLICK_POINTS = [
  { index: 1, say: "the tip of the nose" },
  { index: 33, say: "the outer corner of the eye on the LEFT of the picture" },
  { index: 263, say: "the outer corner of the eye on the RIGHT of the picture" },
  { index: 61, say: "the corner of the mouth on the LEFT of the picture" },
  { index: 291, say: "the corner of the mouth on the RIGHT of the picture" },
  { index: 152, say: "the bottom of the chin" },
];

const nextFrame = () => new Promise((resolve) => requestAnimationFrame(() => resolve()));

async function createLandmarker() {
  let vision;
  try {
    vision = await import(`${MEDIAPIPE}/vision_bundle.mjs`);
  } catch {
    throw new Error("the face finder's files are missing on the PC. Run there: .venv\\Scripts\\python.exe -m pulsescape vendor");
  }
  const { FaceLandmarker, FilesetResolver } = vision;
  const fileset = await FilesetResolver.forVisionTasks(`${MEDIAPIPE}/wasm`);
  const options = (delegate) => ({
    baseOptions: { modelAssetPath: `${MEDIAPIPE}/face_landmarker.task`, delegate },
    runningMode: "IMAGE", // each picture on its own: the views have nothing to do with each other
    numFaces: 1,
  });
  try {
    return await FaceLandmarker.createFromOptions(fileset, options("GPU"));
  } catch {
    return await FaceLandmarker.createFromOptions(fileset, options("CPU"));
  }
}

/**
 * pieces: the scan, from scanface.js readGlb(). canonicalVertices: the
 * canonical face (parseObj().vertices).
 * Returns { find({start, onProgress}), fromClicks(clicks), dispose() }.
 */
export async function createFinder(THREE, pieces, canonicalVertices) {
  const canonical = canonicalPoints(canonicalVertices);
  const landmarker = await createLandmarker();
  const { centre: origin, radius } = boundsOf(pieces);

  // A drawing surface of our own, never shown.
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = SIZE;
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true, preserveDrawingBuffer: true });
  renderer.setPixelRatio(1);
  renderer.setSize(SIZE, SIZE, false);
  const copy = document.createElement("canvas"); // an ordinary picture of what was drawn, for the finder
  copy.width = copy.height = SIZE;
  const copyCtx = copy.getContext("2d", { willReadFrequently: true });

  const scene = new THREE.Scene();
  const holder = new THREE.Group(); // turns the scan: view = viewRotation x (scan - origin)
  holder.matrixAutoUpdate = false;
  scene.add(holder);
  const disposables = [];
  for (const piece of pieces) {
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.BufferAttribute(piece.positions, 3));
    if (piece.uv) geometry.setAttribute("uv", new THREE.BufferAttribute(piece.uv, 2));
    if (piece.colors) geometry.setAttribute("color", new THREE.BufferAttribute(piece.colors, 3));
    geometry.setIndex(new THREE.BufferAttribute(piece.index, 1));
    // Unlit: the photo's own light and shade, as the scan was taken.
    const material = new THREE.MeshBasicMaterial({
      map: piece.uv ? piece.texture : null,
      vertexColors: !!piece.colors,
      color: piece.texture || piece.colors ? 0xffffff : 0xb59080,
      side: THREE.DoubleSide,
    });
    holder.add(new THREE.Mesh(geometry, material));
    disposables.push(geometry, material);
  }
  // "How far away" as a colour: three bytes hold the distance in 16 million steps.
  const depthMaterial = new THREE.ShaderMaterial({
    side: THREE.DoubleSide,
    vertexShader: "void main() { gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }",
    fragmentShader: `void main() {
      float d = gl_FragCoord.z;                              // 0 = nearest, 1 = farthest; even steps in a flat-on view
      vec3 e = fract(d * vec3(1.0, 255.0, 65025.0));
      e.xy -= e.yz / 255.0;
      gl_FragColor = vec4(e, 1.0);                           // alpha 1 = "there is surface here"
    }`,
  });
  const depthTarget = new THREE.WebGLRenderTarget(SIZE, SIZE);
  const depthBytes = new Uint8Array(SIZE * SIZE * 4);
  disposables.push(depthMaterial, depthTarget);

  const NEAR = radius * 0.05;
  const FAR = radius * 4;
  const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, NEAR, FAR);

  /** Aim the view: the scan turned by `rotation`, the picture centred on (cx, cy) and reaching `half` each way. */
  function aim(rotation, cx, cy, half) {
    const r = rotation;
    const o = mat3.apply(r, origin);
    holder.matrix.set(
      r[0], r[1], r[2], -o[0],
      r[3], r[4], r[5], -o[1],
      r[6], r[7], r[8], -o[2],
      0, 0, 0, 1,
    );
    holder.matrixWorldNeedsUpdate = true;
    camera.left = -half; camera.right = half; camera.top = half; camera.bottom = -half;
    camera.position.set(cx, cy, radius * 2);
    camera.lookAt(cx, cy, 0);
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld(true);
  }

  /** The aimed view as a picture in the scan's own colours (into `copy`, for the finder). */
  function drawColours() {
    scene.overrideMaterial = null;
    renderer.setRenderTarget(null);
    renderer.setClearColor(0x7a7a7a, 1); // plain grey behind the scan
    renderer.clear();
    renderer.render(scene, camera);
    copyCtx.drawImage(canvas, 0, 0);
  }

  /** The aimed view once more, each dot holding how far away the surface is (into depthBytes). */
  function drawDepth() {
    scene.overrideMaterial = depthMaterial;
    renderer.setRenderTarget(depthTarget);
    renderer.setClearColor(0x000000, 0); // alpha 0 = "nothing here"
    renderer.clear();
    renderer.render(scene, camera);
    renderer.readRenderTargetPixels(depthTarget, 0, 0, SIZE, SIZE, depthBytes);
    renderer.setRenderTarget(null);
    scene.overrideMaterial = null;
  }

  /** The surface's nearness (view z, larger = nearer the eye) under picture dot (px, py; py counted from the top), or null. */
  function depthAt(px, py) {
    const read = (x, y) => {
      if (x < 0 || y < 0 || x >= SIZE || y >= SIZE) return null;
      const i = 4 * ((SIZE - 1 - y) * SIZE + x); // the graphics chip counts rows from the bottom
      if (depthBytes[i + 3] < 128) return null;
      const d = depthBytes[i] / 255 + depthBytes[i + 1] / 65025 + depthBytes[i + 2] / 16581375;
      return radius * 2 - (NEAR + d * (FAR - NEAR));
    };
    const x = Math.round(px), y = Math.round(py);
    const here = read(x, y);
    if (here != null) return here;
    // Just off the surface's edge (a point on the face's outline): take the nearest surface within 2 dots.
    let best = null;
    for (let dy = -2; dy <= 2; dy++) {
      for (let dx = -2; dx <= 2; dx++) {
        const z = read(x + dx, y + dy);
        if (z != null && (best == null || dx * dx + dy * dy < best.d)) best = { z, d: dx * dx + dy * dy };
      }
    }
    return best?.z ?? null;
  }

  /** One look: the 468 points in this view ({x, y, z|null}, the scan's units), or null if the finder sees no face. */
  function look(rotation, cx, cy, half) {
    aim(rotation, cx, cy, half);
    drawColours();
    const found = landmarker.detect(copy).faceLandmarks?.[0];
    if (!found || found.length < LANDMARKS) return null;
    drawDepth(); // only now: reading the picture back is the slow part
    const points = [];
    for (let i = 0; i < LANDMARKS; i++) {
      const px = found[i].x * SIZE, py = found[i].y * SIZE;
      points.push({ x: cx + (found[i].x - 0.5) * 2 * half, y: cy - (found[i].y - 0.5) * 2 * half, z: depthAt(px, py) });
    }
    return points;
  }

  const boxOf = (points) => {
    const xs = points.map((p) => p.x), ys = points.map((p) => p.y);
    const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
    return { cx: (x0 + x1) / 2, cy: (y0 + y1) / 2, span: Math.max(x1 - x0, y1 - y0) };
  };

  /** From a first sighting to the fit: look again from the front, closer in, a few times. */
  function settle(rotation, points) {
    let fit = fitFromView({ viewRotation: rotation, origin, points }, canonical);
    for (let round = 0; round < ROUNDS && !fit.error; round++) {
      // Face-on is the fit's own rotation; the face's middle and size in that view come from the fit's points.
      const front = fit.rotation;
      const inView = fit.landmarks.map((q) => {
        const p = mat3.apply(mat3.t(fit.rotation), q).map((c, k) => c / fit.scale + fit.centre[k] - origin[k]);
        const v = mat3.apply(front, p);
        return { x: v[0], y: v[1] };
      });
      const box = boxOf(inView);
      const again = look(front, box.cx, box.cy, box.span / FACE_FILLS / 2);
      if (!again) break; // keep what we had
      const next = fitFromView({ viewRotation: front, origin, points: again }, canonical);
      if (next.error) break;
      fit = next;
      if (next.turn_deg < 0.5) break; // looking again changes nothing any more
    }
    return fit;
  }

  /**
   * Find the face. start: a view to try first (a 3x3 rotation: the scan as
   * the user has turned it), or null to try all round. onProgress(text).
   * Returns the fit ({..., method}) or {error}.
   */
  async function find({ start = null, onProgress = () => {} } = {}) {
    const views = [];
    if (start) views.push({ rotation: start, say: "this view" });
    else {
      // "Up" as most files have it (y), then as some do (z), then upside down; each all the way round in 30-degree steps.
      const ups = [mat3.identity(), mat3.turn(-Math.PI / 2, 0), mat3.turn(Math.PI / 2, 0), mat3.turn(Math.PI, 0)];
      for (const up of ups) for (let k = 0; k < 12; k++) views.push({ rotation: mat3.mul(mat3.turn(0, (k * Math.PI) / 6), up), say: "all round" });
    }
    let best = null;
    let seen = 0;
    for (let i = 0; i < views.length; i++) {
      if (i % 3 === 0) {
        onProgress(`Looking for a face on the scan: ${Math.round((i / views.length) * 100)}%`);
        await nextFrame(); // let the page breathe (and show the line above)
      }
      const { rotation } = views[i];
      // The whole scan first; then its upper middle, larger (a scan with shoulders: the head is small in the whole).
      for (const [cy, half] of [[0, radius], [radius * 0.3, radius * 0.55], [0, radius * 0.5]]) {
        const points = look(rotation, 0, cy, half);
        if (!points) continue;
        seen++;
        const fit = settle(rotation, points);
        if (fitProblem(fit)) continue;
        if (!best || fit.residual_cm < best.residual_cm) best = fit;
        break;
      }
      if (best && best.residual_cm < 0.9) break; // a good match: no need to look from the other sides
    }
    if (!best) {
      return {
        error: seen
          ? "something face-like was seen, but it did not hold up as a face on the scan's surface"
          : start ? "no face was seen in this view" : "no face was seen on the scan from any side",
      };
    }
    return { ...best, method: start ? "view" : "found" };
  }

  /**
   * Matching by hand. clicks: [{index (mesh point number, CLICK_POINTS), point: [x, y, z] in the scan's units}].
   * The six points give the turn, size and shift; from the front so found the
   * finder gets one more chance (it is far more exact than six clicks). If it
   * still sees nothing, the generic face's points are laid on the scan,
   * stretched across and up to meet the clicks.
   */
  function fromClicks(clicks, { tryFinder = true } = {}) {
    if (clicks.length < 4) return { error: "at least four points are needed" };
    const sim = similarity(clicks.map((c) => c.point), clicks.map((c) => canonical[c.index]));
    if (!sim) return { error: "these points do not make a face (three in a line, or left and right swapped?)" };
    const front = sim.rotation;
    // The generic face's points as they would be seen from that front, in the scan's units.
    const guess = canonical.map((c) => {
      const p = mat3.apply(mat3.t(front), [c[0] - sim.toMean[0], c[1] - sim.toMean[1], c[2] - sim.toMean[2]]).map((v, k) => v / sim.scale + sim.fromMean[k] - origin[k]);
      const v = mat3.apply(front, p);
      return { x: v[0], y: v[1] };
    });
    const box = boxOf(guess);
    const half = box.span / FACE_FILLS / 2;
    const seen = tryFinder ? look(front, box.cx, box.cy, half) : null;
    if (seen) {
      const fit = settle(front, seen);
      if (!fitProblem(fit)) return { ...fit, method: "found" };
    }
    // Stretch the guess across and up so it meets the clicked points (least squares: one scale and one shift per direction).
    const clicked = clicks.map((c) => {
      const v = mat3.apply(front, [c.point[0] - origin[0], c.point[1] - origin[1], c.point[2] - origin[2]]);
      return { x: v[0], y: v[1] };
    });
    const stretch = (axis) => {
      const from = clicks.map((c) => guess[c.index][axis]);
      const to = clicked.map((c) => c[axis]);
      const n = from.length;
      const fm = from.reduce((a, b) => a + b, 0) / n, tm = to.reduce((a, b) => a + b, 0) / n;
      const varF = from.reduce((a, b) => a + (b - fm) ** 2, 0);
      const k = varF > 1e-12 ? from.reduce((a, b, i) => a + (b - fm) * (to[i] - tm), 0) / varF : 1;
      const scale = k > 0.6 && k < 1.6 ? k : 1; // a wild stretch means bad clicks, not a strange face
      return (v) => tm + scale * (v - fm);
    };
    const sx = stretch("x"), sy = stretch("y");
    aim(front, box.cx, box.cy, half);
    drawDepth();
    const points = guess.map((g) => {
      const x = sx(g.x), y = sy(g.y);
      const px = ((x - box.cx) / (2 * half) + 0.5) * SIZE, py = (0.5 - (y - box.cy) / (2 * half)) * SIZE;
      return { x, y, z: depthAt(px, py) };
    });
    const fit = fitFromView({ viewRotation: front, origin, points }, canonical);
    if (fit.error) return fit;
    const problem = fitProblem(fit);
    return problem ? { error: problem } : { ...fit, method: "clicked" };
  }

  return {
    find,
    fromClicks,
    /** The last picture drawn for the finder (for a look when something goes wrong). */
    picture: () => copy,
    dispose() {
      for (const d of disposables) d.dispose();
      renderer.dispose();
      renderer.forceContextLoss(); // give the graphics context back: a browser allows only a handful at once
      landmarker.close?.();
    },
  };
}
