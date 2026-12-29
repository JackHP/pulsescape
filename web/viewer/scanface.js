// The pulse map on a 3D scan of your own face.
//
// The generic mask (face3d.js) is the face mesh's 468 points joined into
// triangles, coloured region by region. A scan is something else: a shape of
// its own with a photo wrapped around it, in its own units, turned any way.
// To paint the map on it we need to know where the mesh's points lie ON the
// scan. scanfit.js finds that (once per scan) and the result is a "fit":
//
//   rotation, scale, centre   turn, size and shift that bring the scan
//                             face-on, in centimetres, where the mask sits:
//                                 q = scale x rotation x (p - centre)
//   landmarks                 the mesh's 468 points on the scan, in those
//                             same face-on centimetres
//
// Two halves, like face3d.js:
//  1. Pure helpers (no three.js, no DOM): the arithmetic of the fit, cutting
//     the scan to the mask's outline, and blending the region colours
//     smoothly over it. tests/js_scanface.mjs tests them in node.
//  2. Drawing (three.js): reading a .glb file, and the scan as an object the
//     3D face of face3d.js can show instead of the mask.

import {
  FADE, FLUSH, LOW_CONFIDENCE_RGB, VIEWS, flushAmounts, mix, regionValue, scaleColour, srgbToLinear,
  triangleRegions, valueToT,
} from "./face3d.js";

export const LANDMARKS = 468;
/** How far (cm) in front of or behind the mask a piece of the scan may lie and still count as face. */
export const DEPTH_CM = 2.0;
/** How strongly a map colour covers the scan's own colours in the six map views (0..1). */
export const PAINT_OPACITY = 0.8;
/** Skin that is measured but not trusted: its colour is taken away and this much mid grey laid on. */
export const LOW_PAINT = 0.6;
/** Fits worse than this are not believed: the scan's points are this far (cm, typical) from a face's. */
export const MAX_RESIDUAL_CM = 1.6;
/** A mesh point this far (cm) from where a face has it did not land on the face (hair, an ear, what lies behind). */
export const STRAY_CM = 2.5;
/** ...and at least this share of the mesh's points must have landed on the scan. */
export const MIN_HIT_SHARE = 0.7;

const finite = (v) => typeof v === "number" && Number.isFinite(v);
const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));

// ---- 3x3 matrices (row-major arrays of 9 numbers) -------------------------------------------

export const mat3 = {
  identity: () => [1, 0, 0, 0, 1, 0, 0, 0, 1],
  mul: (a, b) => Array.from({ length: 9 }, (_, i) => {
    const r = Math.floor(i / 3), c = i % 3;
    return a[3 * r] * b[c] + a[3 * r + 1] * b[3 + c] + a[3 * r + 2] * b[6 + c];
  }),
  t: (a) => [a[0], a[3], a[6], a[1], a[4], a[7], a[2], a[5], a[8]],
  det: (a) => a[0] * (a[4] * a[8] - a[5] * a[7]) - a[1] * (a[3] * a[8] - a[5] * a[6]) + a[2] * (a[3] * a[7] - a[4] * a[6]),
  inv(a) {
    const d = mat3.det(a);
    if (!Number.isFinite(d) || Math.abs(d) < 1e-300) return null;
    return [
      a[4] * a[8] - a[5] * a[7], a[2] * a[7] - a[1] * a[8], a[1] * a[5] - a[2] * a[4],
      a[5] * a[6] - a[3] * a[8], a[0] * a[8] - a[2] * a[6], a[2] * a[3] - a[0] * a[5],
      a[3] * a[7] - a[4] * a[6], a[1] * a[6] - a[0] * a[7], a[0] * a[4] - a[1] * a[3],
    ].map((v) => v / d);
  },
  apply: (a, v) => [
    a[0] * v[0] + a[1] * v[1] + a[2] * v[2],
    a[3] * v[0] + a[4] * v[1] + a[5] * v[2],
    a[6] * v[0] + a[7] * v[1] + a[8] * v[2],
  ],
  /** Turn about the x axis by `a` radians, then (applied first) about the y axis by `b`: Rx(a) · Ry(b). */
  turn(a, b) {
    const [ca, sa, cb, sb] = [Math.cos(a), Math.sin(a), Math.cos(b), Math.sin(b)];
    return mat3.mul([1, 0, 0, 0, ca, -sa, 0, sa, ca], [cb, 0, sb, 0, 1, 0, -sb, 0, cb]);
  },
  /** By how many degrees a rotation matrix turns things (0 = not at all). */
  angleDeg: (r) => (Math.acos(clamp((r[0] + r[4] + r[8] - 1) / 2, -1, 1)) * 180) / Math.PI,
};

/**
 * The pure rotation hidden in a matrix (its "polar factor").
 * Averaging a matrix with the transpose of its inverse, again and again,
 * squeezes out all stretching and leaves only the turn. Returns null if the
 * matrix is flat (no inverse) or holds a mirror image (determinant < 0).
 */
export function rotationOf(m) {
  const size = Math.hypot(...m) || 1;
  let r = m.map((v) => v / size);
  for (let k = 0; k < 100; k++) {
    const inv = mat3.inv(r);
    if (!inv) return null;
    const invT = mat3.t(inv);
    const next = r.map((v, i) => (v + invT[i]) / 2);
    const done = next.every((v, i) => Math.abs(v - r[i]) < 1e-13);
    r = next;
    if (done) break;
  }
  return mat3.det(r) > 0 ? r : null;
}

/**
 * The turn, size and shift that lay one set of points on another as well as
 * possible without bending them ("similarity", by least squares):
 *     to ≈ scale x rotation x (from - fromMean) + toMean
 * from, to: arrays of [x, y, z], same length, matching one to one.
 * Returns {rotation, scale, fromMean, toMean, rms} or null (too few points,
 * all in a line or a plane, or one set is the other's mirror image).
 */
export function similarity(from, to) {
  const n = from.length;
  if (n < 4 || to.length !== n) return null;
  const mean = (pts) => pts.reduce((m, p) => [m[0] + p[0] / n, m[1] + p[1] / n, m[2] + p[2] / n], [0, 0, 0]);
  const fm = mean(from);
  const tm = mean(to);
  // H adds up, over all points, "where it should go" times "where it is": the
  // rotation that best lines the two sets up is the pure rotation inside H.
  const H = new Array(9).fill(0);
  let spread = 0;
  for (let i = 0; i < n; i++) {
    const f = [from[i][0] - fm[0], from[i][1] - fm[1], from[i][2] - fm[2]];
    const t = [to[i][0] - tm[0], to[i][1] - tm[1], to[i][2] - tm[2]];
    for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) H[3 * r + c] += t[r] * f[c];
    spread += f[0] * f[0] + f[1] * f[1] + f[2] * f[2];
  }
  if (!(spread > 0)) return null;
  const rotation = rotationOf(H);
  if (!rotation) return null;
  let along = 0;
  for (let i = 0; i < n; i++) {
    const f = mat3.apply(rotation, [from[i][0] - fm[0], from[i][1] - fm[1], from[i][2] - fm[2]]);
    along += f[0] * (to[i][0] - tm[0]) + f[1] * (to[i][1] - tm[1]) + f[2] * (to[i][2] - tm[2]);
  }
  const scale = along / spread;
  if (!(scale > 0) || !Number.isFinite(scale)) return null;
  let sq = 0;
  for (let i = 0; i < n; i++) {
    const f = mat3.apply(rotation, [from[i][0] - fm[0], from[i][1] - fm[1], from[i][2] - fm[2]]);
    for (let k = 0; k < 3; k++) sq += (scale * f[k] + tm[k] - to[i][k]) ** 2;
  }
  return { rotation, scale, fromMean: fm, toMean: tm, rms: Math.sqrt(sq / n) };
}

/** The canonical face's points as [[x, y, z], ...] (cm) from the flat array parseObj() gives. */
export function canonicalPoints(vertices) {
  return Array.from({ length: Math.min(LANDMARKS, vertices.length / 3) }, (_, i) => [vertices[3 * i], vertices[3 * i + 1], vertices[3 * i + 2]]);
}

/**
 * From one look at the scan to a fit.
 *
 * scanfit.js draws the scan as a picture, seen from some side, and the face
 * finder places the mesh's 468 points on that picture. For each point we
 * then know: across and up in the picture (x, y) and, read from the scan's
 * surface under it, how near it is (z; null where the point fell beside the
 * scan). All in the scan's own units, as seen in that view:
 *     view = viewRotation x (scan - origin)
 *
 * Here those points are carried back into the scan's own space and laid on
 * the canonical face (a generic face in cm, facing forwards) by turn, size
 * and shift only, so the scan keeps its own shape and only its pose and
 * units change. Points that missed the scan get the depth the generic face
 * would have there; they only finish the outline.
 *
 * Returns the fit (see the top of the file) plus:
 *   residual_cm  how far the scan's points are from the generic face's, typically
 *   hits         how many points landed on the scan's face
 *   turn_deg     how far from face-on the view was
 * or {error: "..."}.
 */
export function fitFromView({ viewRotation, origin = [0, 0, 0], points }, canonical) {
  if (!Array.isArray(points) || points.length < LANDMARKS || canonical.length < LANDMARKS) return { error: "not a full set of face points" };
  const back = mat3.t(viewRotation); // a rotation's transpose undoes it
  const toScan = (v) => mat3.apply(back, v).map((c, k) => c + origin[k]);
  let hit = [];
  for (let i = 0; i < LANDMARKS; i++) if (finite(points[i]?.x) && finite(points[i]?.y) && finite(points[i]?.z)) hit.push(i);
  // A point on the face's outline can land just beside the face: on the hair,
  // an ear, the neck, whatever lies behind. Its depth is then not the
  // face's. So: fit, look for points that ended up far from where a face has
  // them (strays), and fit again without them, a few times. A stray is
  // treated like a point that missed the scan.
  let sim = null, rotation, scale, centre, place;
  for (let pass = 0; pass < 4; pass++) {
    if (hit.length < MIN_HIT_SHARE * LANDMARKS) {
      return { error: `only ${hit.length} of ${LANDMARKS} face points landed on the scan`, hits: hit.length };
    }
    sim = similarity(hit.map((i) => toScan([points[i].x, points[i].y, points[i].z])), hit.map((i) => canonical[i]));
    if (!sim) return { error: "the points found do not line up with a face (a mirrored scan?)", hits: hit.length };
    ({ rotation, scale } = sim);
    // q = scale x rotation x (p - centre): choose centre so the points' middle lands on the generic face's middle.
    const c0 = mat3.apply(mat3.t(rotation), sim.toMean).map((c, k) => sim.fromMean[k] - c / scale);
    const [r, s] = [rotation, scale];
    centre = c0;
    place = (p) => mat3.apply(r, [p[0] - c0[0], p[1] - c0[1], p[2] - c0[2]]).map((c) => c * s);
    const off = hit.map((i) => {
      const q = place(toScan([points[i].x, points[i].y, points[i].z]));
      return Math.hypot(q[0] - canonical[i][0], q[1] - canonical[i][1], q[2] - canonical[i][2]);
    });
    const typical = [...off].sort((a, b) => a - b)[off.length >> 1];
    const limit = Math.max(STRAY_CM, 3 * typical);
    const kept = hit.filter((_, k) => off[k] <= limit);
    if (kept.length === hit.length) break;
    hit = kept;
  }
  const onScan = new Set(hit);
  const landmarks = [];
  let sq = 0;
  for (let i = 0; i < LANDMARKS; i++) {
    let z = onScan.has(i) ? points[i].z : null;
    if (!finite(z)) {
      // Where the generic face would be, seen in this view: only its nearness is used.
      const inScan = mat3.apply(mat3.t(rotation), canonical[i]).map((c, k) => c / scale + centre[k]);
      z = mat3.apply(viewRotation, [inScan[0] - origin[0], inScan[1] - origin[1], inScan[2] - origin[2]])[2];
    }
    const q = place(toScan([points[i].x, points[i].y, z]));
    if (!q.every(finite)) return { error: "a face point has no position", hits: hit.length };
    landmarks.push(q.map((c) => Math.round(c * 1000) / 1000));
  }
  for (const i of hit) for (let k = 0; k < 3; k++) sq += (landmarks[i][k] - canonical[i][k]) ** 2;
  return {
    version: 1,
    rotation,
    scale,
    centre,
    landmarks,
    residual_cm: Math.sqrt(sq / hit.length),
    hits: hit.length,
    turn_deg: mat3.angleDeg(mat3.mul(rotation, back)),
  };
}

/** Is this fit good enough to believe? Returns null, or the reason it is not. */
export function fitProblem(fit) {
  if (!fit || fit.error) return fit?.error ?? "no face found";
  if (fit.hits < MIN_HIT_SHARE * LANDMARKS) return `only ${fit.hits} of ${LANDMARKS} face points landed on the scan`;
  if (!(fit.residual_cm <= MAX_RESIDUAL_CM)) {
    return `what was found is not shaped like a face (off by ${fit.residual_cm.toFixed(1)} cm, at most ${MAX_RESIDUAL_CM} allowed)`;
  }
  return null;
}

/** The scan's points (flat x, y, z array, its own units) face-on in cm: q = scale x rotation x (p - centre). */
export function applyFit(positions, fit) {
  const { rotation: r, scale: s, centre: c } = fit;
  const out = new Float32Array(positions.length);
  for (let i = 0; i < positions.length; i += 3) {
    const x = positions[i] - c[0], y = positions[i + 1] - c[1], z = positions[i + 2] - c[2];
    out[i] = s * (r[0] * x + r[1] * y + r[2] * z);
    out[i + 1] = s * (r[3] * x + r[4] * y + r[5] * z);
    out[i + 2] = s * (r[6] * x + r[7] * y + r[8] * z);
  }
  return out;
}

/**
 * Which part of the scan is the face, and where on the mask each of its points lies.
 *
 * Seen from the front, the mask is a patchwork of flat triangles. A point of
 * the scan belongs to the mask triangle it falls in when both are looked at
 * from the front, PROVIDED it is also about as near as that triangle: the
 * back of the head and the ears fall "in" a triangle too, only centimetres
 * behind it.
 *
 * q: the scan's points face-on in cm (applyFit). landmarks: the fit's 468
 * points, flat. triangles: the mask's triangles (three landmark numbers each).
 * Returns, per scan point:
 *   tri    the mask triangle it lies in, or -1 (not face)
 *   bary   three weights adding up to 1: how near it is to each of that
 *          triangle's corners (all on one corner = exactly there). Used to
 *          blend the corners' colours smoothly across the triangle.
 */
export function cutToMask(q, landmarks, triangles, { depthCm = DEPTH_CM, cellCm = 1 } = {}) {
  const n = q.length / 3;
  const nT = triangles.length / 3;
  const tri = new Int32Array(n).fill(-1);
  const bary = new Float32Array(n * 3);
  // A coarse grid over the mask (1 cm squares): each square lists the
  // triangles touching it, so a point is tested against a handful, not all 900.
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (let i = 0; i < landmarks.length; i += 3) {
    x0 = Math.min(x0, landmarks[i]); x1 = Math.max(x1, landmarks[i]);
    y0 = Math.min(y0, landmarks[i + 1]); y1 = Math.max(y1, landmarks[i + 1]);
  }
  const nx = Math.max(1, Math.ceil((x1 - x0) / cellCm));
  const ny = Math.max(1, Math.ceil((y1 - y0) / cellCm));
  const cells = Array.from({ length: nx * ny }, () => []);
  const cellOf = (v, lo, count) => clamp(Math.floor((v - lo) / cellCm), 0, count - 1);
  for (let t = 0; t < nT; t++) {
    const [a, b, c] = [triangles[3 * t] * 3, triangles[3 * t + 1] * 3, triangles[3 * t + 2] * 3];
    const area = (landmarks[b] - landmarks[a]) * (landmarks[c + 1] - landmarks[a + 1])
      - (landmarks[c] - landmarks[a]) * (landmarks[b + 1] - landmarks[a + 1]);
    if (Math.abs(area) < 1e-6) continue; // seen edge-on from the front: it covers nothing
    const cx0 = cellOf(Math.min(landmarks[a], landmarks[b], landmarks[c]), x0, nx);
    const cx1 = cellOf(Math.max(landmarks[a], landmarks[b], landmarks[c]), x0, nx);
    const cy0 = cellOf(Math.min(landmarks[a + 1], landmarks[b + 1], landmarks[c + 1]), y0, ny);
    const cy1 = cellOf(Math.max(landmarks[a + 1], landmarks[b + 1], landmarks[c + 1]), y0, ny);
    for (let cy = cy0; cy <= cy1; cy++) for (let cx = cx0; cx <= cx1; cx++) cells[cy * nx + cx].push(t);
  }
  const EDGE = -1e-4; // a point exactly on a shared edge belongs to both triangles: accept either
  for (let i = 0; i < n; i++) {
    const x = q[3 * i], y = q[3 * i + 1], z = q[3 * i + 2];
    if (x < x0 || x > x1 || y < y0 || y > y1) continue;
    let best = depthCm;
    for (const t of cells[cellOf(y, y0, ny) * nx + cellOf(x, x0, nx)]) {
      const [a, b, c] = [triangles[3 * t] * 3, triangles[3 * t + 1] * 3, triangles[3 * t + 2] * 3];
      const ax = landmarks[a], ay = landmarks[a + 1];
      const e1x = landmarks[b] - ax, e1y = landmarks[b + 1] - ay;
      const e2x = landmarks[c] - ax, e2y = landmarks[c + 1] - ay;
      const area = e1x * e2y - e2x * e1y;
      const wb = ((x - ax) * e2y - e2x * (y - ay)) / area;
      const wc = (e1x * (y - ay) - (x - ax) * e1y) / area;
      const wa = 1 - wb - wc;
      if (wa < EDGE || wb < EDGE || wc < EDGE) continue;
      const dz = Math.abs(z - (wa * landmarks[a + 2] + wb * landmarks[b + 2] + wc * landmarks[c + 2]));
      if (dz <= best) {
        best = dz;
        tri[i] = t;
        bary[3 * i] = wa; bary[3 * i + 1] = wb; bary[3 * i + 2] = wc;
      }
    }
  }
  return { tri, bary };
}

/**
 * For blending: which skin regions meet at each of the mesh's 468 points.
 *
 * On the mask every triangle has one flat colour, its region's. On the scan
 * the colours should run into each other without borders. So each mesh
 * point gets the average of the triangles around it, and across a triangle
 * the three corners' colours are blended (by `bary` above). Triangles that
 * belong to no region (eyes, brows, lips, the face's edge) count as "no
 * paint": around them the scan's own colours show.
 *
 * Returns an array of 468 lists of [regionIndex, weight]; a point's weights
 * add up to the share of its surrounding triangles that are measured skin.
 */
export function landmarkRegions(triangles, regions, count = LANDMARKS) {
  const owner = triangleRegions(triangles, regions);
  const around = new Array(count).fill(0);
  const sums = Array.from({ length: count }, () => new Map());
  for (let t = 0; t < owner.length; t++) {
    for (let k = 0; k < 3; k++) {
      const v = triangles[3 * t + k];
      if (v >= count) continue;
      around[v]++;
      if (owner[t] >= 0) sums[v].set(owner[t], (sums[v].get(owner[t]) ?? 0) + 1);
    }
  }
  return sums.map((m, v) => [...m].map(([k, hits]) => [k, hits / around[v]]));
}

/**
 * What a view paints on one region of the scan:
 *   rgb   the paint's colour (as on screen, 0..1)
 *   a     how much of it: 0 = the scan's own colours, 1 = only paint
 *   grey  how much of the scan's own colour is taken away underneath
 *         (1 = that skin is shown in grey: measured, but not trusted)
 */
export function regionPaint(view, id, ctx, range, phase = 0, pump = 0) {
  const none = { rgb: [0, 0, 0], a: 0, grey: 0 };
  const low = { rgb: LOW_CONFIDENCE_RGB, a: LOW_PAINT, grey: 1 };
  if (view === "flush") {
    const v = regionValue("flush", id, ctx);
    if (v.kind === "none") return none;
    if (v.kind === "low") return low;
    const { red, blue } = flushAmounts(v.region, ctx.typical, pump);
    // Blue lies on the skin, the red flush over the blue: one paint with the same look.
    const a = 1 - (1 - blue) * (1 - red);
    if (a <= 0) return none;
    return { rgb: FLUSH.blue.map((b, k) => (b * blue * (1 - red) + FLUSH.red[k] * red) / a), a, grey: 0 };
  }
  const v = regionValue(view, id, ctx, phase);
  if (v.kind === "none") return none;
  if (v.kind === "low") return low;
  const scale = VIEWS[view].scale;
  const rgb = scaleColour(scale, valueToT(view, v.value, range));
  return { rgb: v.faded ? mix(rgb, scaleColour(scale, 0.5), FADE) : rgb, a: PAINT_OPACITY, grey: 0 };
}

/**
 * Region paints -> paint at each of the 468 mesh points (the average of the
 * regions meeting there; landmarkRegions()). Colours are averaged as light
 * ("linear"), weighted by how much paint each brings, so a painted region
 * next to an unpainted one fades out instead of going dark.
 * Returns a Float32Array of 468 x 2 x 4 numbers, laid out as a picture two
 * rows high for the graphics chip: row 0 = red, green, blue (linear), amount
 * of paint; row 1 = amount of grey, then three unused numbers.
 */
export function landmarkPaint(paints, meeting) {
  const n = meeting.length;
  const out = new Float32Array(n * 8);
  for (let v = 0; v < n; v++) {
    let r = 0, g = 0, b = 0, a = 0, grey = 0;
    for (const [k, w] of meeting[v]) {
      const p = paints[k];
      if (!p) continue;
      r += w * p.a * srgbToLinear(p.rgb[0]);
      g += w * p.a * srgbToLinear(p.rgb[1]);
      b += w * p.a * srgbToLinear(p.rgb[2]);
      a += w * p.a;
      grey += w * p.grey;
    }
    if (a > 1e-6) out.set([r / a, g / a, b / a, a], 4 * v);
    out[4 * (n + v)] = grey;
  }
  return out;
}

// ---- drawing (three.js) ------------------------------------------------------------------

/**
 * Read a .glb file into plain numbers: a list of pieces, each with
 *   positions (x, y, z per point, the file's own units), index (three point
 *   numbers per triangle), uv (where each point is on the photo) or null,
 *   colors (per point) or null, texture (the photo, a three.js texture) or null.
 * Throws an Error whose message can be shown.
 */
export async function readGlb(THREE, url) {
  const { GLTFLoader } = await import("three/addons/loaders/GLTFLoader.js");
  let gltf;
  try {
    gltf = await new GLTFLoader().loadAsync(url);
  } catch (err) {
    const text = String(err?.message ?? err);
    if (/draco|meshopt/i.test(text)) {
      throw new Error("this file is packed in a way this page cannot open (compressed GLB). Export it again without compression, or as plain GLB");
    }
    throw new Error(`the file could not be read as GLB (${text})`);
  }
  gltf.scene.updateMatrixWorld(true);
  const pieces = [];
  gltf.scene.traverse((node) => {
    const g = node.geometry;
    if (!node.isMesh || !g?.attributes?.position) return;
    const pos = g.attributes.position;
    const positions = new Float32Array(pos.count * 3);
    const v = new THREE.Vector3();
    for (let i = 0; i < pos.count; i++) {
      v.fromBufferAttribute(pos, i).applyMatrix4(node.matrixWorld); // where the file places this piece
      positions.set([v.x, v.y, v.z], 3 * i);
    }
    const copy = (attr, size) => {
      if (!attr) return null;
      const out = new Float32Array(attr.count * size);
      const get = ["getX", "getY", "getZ"];
      for (let i = 0; i < attr.count; i++) for (let k = 0; k < size; k++) out[size * i + k] = attr[get[k]](i);
      return out;
    };
    const index = g.index
      ? Uint32Array.from(g.index.array)
      : Uint32Array.from({ length: pos.count - (pos.count % 3) }, (_, i) => i);
    const material = Array.isArray(node.material) ? node.material[0] : node.material;
    pieces.push({ positions, index, uv: copy(g.attributes.uv, 2), colors: copy(g.attributes.color, 3), texture: material?.map ?? null });
  });
  if (!pieces.length) throw new Error("the file holds no surface (a point cloud or splat? Scan in Mesh mode)");
  return pieces;
}

/** The box around all pieces' points: {centre, radius} (radius: half its longest diagonal). */
export function boundsOf(pieces) {
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (const p of pieces) {
    for (let i = 0; i < p.positions.length; i++) {
      const v = p.positions[i];
      if (v < lo[i % 3]) lo[i % 3] = v;
      if (v > hi[i % 3]) hi[i % 3] = v;
    }
  }
  const centre = lo.map((v, k) => (v + hi[k]) / 2);
  return { centre, radius: Math.hypot(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]) / 2 };
}

// The scan's shader: its own colours, with the map's paint blended over them.
//
// Each point of the scan carries the three mesh points of the mask triangle
// it lies in (a_lm) and its weights towards them (a_bary). The paint of all
// 468 mesh points is a tiny picture (u_paint, 468 x 2) that is replaced
// whenever the map or the heartbeat's moment changes: the 100,000 points of
// the scan are never touched again, the graphics chip looks the paint up.
const VERTEX = `
attribute vec3 a_lm;      // the three mesh points around this point of the scan
attribute vec3 a_bary;    // its weights towards them (add up to 1)
attribute float a_inside; // 1 = part of the face, 0 = outside the mask's outline
uniform sampler2D u_paint;
varying vec2 v_uv;
varying vec3 v_tint;
varying vec4 v_paint;     // rgb x amount, amount
varying float v_grey;
varying float v_inside;
void main() {
  vec4 paint = vec4(0.0);
  float grey = 0.0;
  for (int k = 0; k < 3; k++) {
    int at = int(a_lm[k] + 0.5);
    vec4 p = texelFetch(u_paint, ivec2(at, 0), 0);
    paint += a_bary[k] * vec4(p.rgb * p.a, p.a);   // colour counted by its amount: no paint adds no colour
    grey += a_bary[k] * texelFetch(u_paint, ivec2(at, 1), 0).r;
  }
  v_paint = paint * a_inside;
  v_grey = grey * a_inside;
  v_inside = a_inside;
  v_uv = uv;
  #ifdef USE_COLOR
  v_tint = color.rgb;
  #else
  v_tint = vec3(1.0);
  #endif
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}`;

const FRAGMENT = `
uniform sampler2D u_map;  // the scan's photo
uniform float u_hasMap;
uniform float u_cut;      // 1 = hide what lies outside the mask's outline
uniform float u_hatch;    // screen pixels from one hatch stripe to the next; 0 = no hatching, grey instead
varying vec2 v_uv;
varying vec3 v_tint;
varying vec4 v_paint;
varying float v_grey;
varying float v_inside;
void main() {
  if (u_cut > 0.5 && v_inside < 0.5) discard;
  vec3 base = u_hasMap > 0.5 ? texture2D(u_map, v_uv).rgb * v_tint : v_tint;
  float light = dot(base, vec3(0.2126, 0.7152, 0.0722));   // how bright the eye finds this colour
  if (u_hatch > 0.5) {
    // not trusted, hatched: the skin keeps its own colour, with thin diagonal stripes darkened
    // into it. The stripes are laid out on the screen, so they stay even as the face turns.
    float across = mod(gl_FragCoord.x + gl_FragCoord.y, u_hatch);
    base *= mix(1.0, 0.42, step(across, u_hatch * 0.34) * smoothstep(0.4, 0.6, v_grey));
  } else {
    base = mix(base, vec3(light), clamp(v_grey, 0.0, 1.0));  // not trusted: the skin in grey
  }
  vec3 paint = v_paint.a > 0.0001 ? v_paint.rgb / v_paint.a : vec3(0.0);
  gl_FragColor = vec4(mix(base, paint, clamp(v_paint.a, 0.0, 1.0)), 1.0);
  #include <colorspace_fragment>
}`;

const NO_SKIN_PHOTO = [0.62, 0.47, 0.4]; // a scan without colours: a plain skin tone, so paint still shows on it

/**
 * The scan as something the 3D face can show (face3d.js setOverlay()).
 *
 * pieces: from readGlb(). fit: where the face is on it, or null: then the
 * whole scan is shown as it is, to look at and to turn towards you.
 * obj, regions, features: the mask (canonical face, shared/regions.json).
 *
 * hatch: draw "measured, but not trusted" as hatching over the scan's own
 * skin (the new screen's mark) instead of turning that skin grey; a number =
 * screen pixels between stripes. The paints handed to setPaint() should then
 * bring no grey paint of their own for such regions (a: 0, grey: 1).
 *
 * Returns { object, setPaint(paints per region), regionAt(hit), showOutlines(on),
 *           toScan(worldPoint), stats, dispose() }.
 */
export function createScanFace(THREE, { pieces, fit = null, obj, regions, features = {}, hatch = 0 }) {
  const object = new THREE.Group();
  const meeting = landmarkRegions(obj.triangles, regions);
  const owner = triangleRegions(obj.triangles, regions);
  const paintData = new Float32Array(LANDMARKS * 8);
  const paintTexture = new THREE.DataTexture(paintData, LANDMARKS, 2, THREE.RGBAFormat, THREE.FloatType);
  paintTexture.minFilter = paintTexture.magFilter = THREE.NearestFilter;
  paintTexture.needsUpdate = true;
  const stats = { points: 0, triangles: 0, facePoints: 0, faceTriangles: 0 };
  const meshes = [];
  const disposables = [paintTexture];

  // Where things end up on screen. With a fit: face-on in cm, mirrored like
  // the mask ("as in a mirror") and centred as the mask is. Without: the
  // scan as it is, only moved to the middle and sized to fill the view.
  const marks = fit ? Float32Array.from(fit.landmarks.flat()) : null;
  let shift = [0, 0, 0];
  let size = 1;
  if (fit) {
    const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < marks.length; i++) {
      lo[i % 3] = Math.min(lo[i % 3], marks[i]);
      hi[i % 3] = Math.max(hi[i % 3], marks[i]);
    }
    shift = lo.map((v, k) => (v + hi[k]) / 2);
  } else {
    const b = boundsOf(pieces);
    shift = b.centre;
    size = b.radius > 0 ? 11 / b.radius : 1; // the view is laid out for a face of about 18 cm
  }
  const mirror = fit ? -1 : 1;
  const place = (q, i) => [mirror * (q[i] - shift[0]) * size, (q[i + 1] - shift[1]) * size, (q[i + 2] - shift[2]) * size];

  for (const piece of pieces) {
    const q = fit ? applyFit(piece.positions, fit) : piece.positions;
    const n = q.length / 3;
    const cut = fit ? cutToMask(q, marks, obj.triangles) : null;
    stats.points += n;
    stats.triangles += piece.index.length / 3;
    // Keep the triangles with at least one corner on the face; the shader
    // hides the part of them that lies outside, so the edge follows the outline.
    const remap = new Int32Array(n).fill(-1);
    const keep = [];
    const index = [];
    for (let t = 0; t < piece.index.length; t += 3) {
      const [a, b, c] = [piece.index[t], piece.index[t + 1], piece.index[t + 2]];
      if (cut && cut.tri[a] < 0 && cut.tri[b] < 0 && cut.tri[c] < 0) continue;
      const corners = mirror < 0 ? [a, c, b] : [a, b, c]; // mirroring turns a triangle's front to the back: swap two corners
      for (const v of corners) {
        if (remap[v] < 0) {
          remap[v] = keep.length;
          keep.push(v);
        }
        index.push(remap[v]);
      }
    }
    if (!index.length) continue;
    const m = keep.length;
    const position = new Float32Array(m * 3);
    const lm = new Float32Array(m * 3);
    const bary = new Float32Array(m * 3);
    const inside = new Float32Array(m);
    const maskTri = new Int32Array(m).fill(-1);
    keep.forEach((v, i) => {
      position.set(place(q, 3 * v), 3 * i);
      if (!cut) return void (inside[i] = 1);
      const t = cut.tri[v];
      maskTri[i] = t;
      if (t < 0) return; // outside the outline: carries no paint, and is hidden
      inside[i] = 1;
      lm.set([obj.triangles[3 * t], obj.triangles[3 * t + 1], obj.triangles[3 * t + 2]], 3 * i);
      bary.set(cut.bary.subarray(3 * v, 3 * v + 3), 3 * i);
      stats.facePoints++;
    });
    stats.faceTriangles += index.length / 3;
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.BufferAttribute(position, 3));
    geometry.setAttribute("a_lm", new THREE.BufferAttribute(lm, 3));
    geometry.setAttribute("a_bary", new THREE.BufferAttribute(bary, 3));
    geometry.setAttribute("a_inside", new THREE.BufferAttribute(inside, 1));
    const uv = new Float32Array(m * 2);
    if (piece.uv) keep.forEach((v, i) => uv.set(piece.uv.subarray(2 * v, 2 * v + 2), 2 * i));
    geometry.setAttribute("uv", new THREE.BufferAttribute(uv, 2));
    const hasColours = !!piece.colors || !piece.texture;
    if (hasColours) {
      const colour = new Float32Array(m * 3);
      keep.forEach((v, i) => colour.set(piece.colors ? piece.colors.subarray(3 * v, 3 * v + 3) : NO_SKIN_PHOTO.map(srgbToLinear), 3 * i));
      geometry.setAttribute("color", new THREE.BufferAttribute(colour, 3));
    }
    geometry.setIndex(new THREE.BufferAttribute(Uint32Array.from(index), 1));
    geometry.computeBoundingSphere();
    const material = new THREE.ShaderMaterial({
      vertexShader: VERTEX,
      fragmentShader: FRAGMENT,
      vertexColors: hasColours,
      side: THREE.DoubleSide,
      uniforms: {
        u_paint: { value: paintTexture },
        u_map: { value: piece.texture },
        u_hasMap: { value: piece.texture && piece.uv ? 1 : 0 },
        u_cut: { value: cut ? 1 : 0 },
        u_hatch: { value: Number(hatch) || 0 },
      },
    });
    const mesh = new THREE.Mesh(geometry, material);
    mesh.userData.maskTri = maskTri;
    object.add(mesh);
    meshes.push(mesh);
    disposables.push(geometry, material);
  }

  // The mask's thin outlines of eyes, brows and lips, laid on the scan: the
  // check that the match is right ("do they sit on my eyes and lips?").
  let outlines = null;
  if (fit) {
    const segments = [];
    for (const name of ["face_oval", "eye_right", "eye_left", "brow_right", "brow_left", "lips_outer"]) {
      const loop = features[name];
      if (!Array.isArray(loop)) continue;
      const closed = !name.startsWith("brow");
      for (let i = 0; i < loop.length - (closed ? 0 : 1); i++) segments.push(loop[i], loop[(i + 1) % loop.length]);
    }
    const linePos = new Float32Array(segments.length * 3);
    segments.forEach((v, i) => {
      const p = place(marks, 3 * v);
      linePos.set([p[0], p[1], p[2] + 0.08], 3 * i); // a hair in front of the skin, so the line isn't half buried
    });
    const lineGeometry = new THREE.BufferGeometry();
    lineGeometry.setAttribute("position", new THREE.BufferAttribute(linePos, 3));
    const lineMaterial = new THREE.LineBasicMaterial({ color: 0x2ff7c0, depthTest: false });
    outlines = new THREE.LineSegments(lineGeometry, lineMaterial);
    outlines.renderOrder = 2;
    outlines.visible = false;
    object.add(outlines);
    disposables.push(lineGeometry, lineMaterial);
  }

  return {
    object,
    stats,
    matched: !!fit,
    /** paints: one {rgb, a, grey} per region, in regions order (regionPaint()); null clears. */
    setPaint(paints) {
      paintData.set(paints ? landmarkPaint(paints, meeting) : new Float32Array(LANDMARKS * 8));
      paintTexture.needsUpdate = true;
    },
    /** The region under a point the mouse hit (a three.js raycaster hit on this object), or -1. */
    regionAt(hit) {
      const tris = hit?.object?.userData?.maskTri;
      if (!tris || !hit.face) return -1;
      // The corner of the hit triangle that lies on the face decides (at the outline one or two do not).
      for (const v of [hit.face.a, hit.face.b, hit.face.c]) if (tris[v] >= 0) return owner[tris[v]];
      return -1;
    },
    showOutlines(on) {
      if (outlines) outlines.visible = !!on;
    },
    /** A point on screen space of this object (its own drawn coordinates) -> the scan file's coordinates. Unmatched scans only. */
    toScan(local) {
      return [local.x / size + shift[0], local.y / size + shift[1], local.z / size + shift[2]];
    },
    dispose() {
      for (const d of disposables) d.dispose();
    },
  };
}
