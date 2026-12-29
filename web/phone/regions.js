// Skin regions for the Phase 2 pulse map (shared/regions.json): average the
// colour of every region, each frame. Same idea as patches.js, for ~80
// regions made of face-mesh triangles instead of 3 hand-drawn polygons.
//
// Must match pulsescape/regions.py exactly (tests compare them): a pixel
// belongs to a triangle if its CENTRE is inside; where two triangles share
// an edge, both measure it from its upper end, so they compute the very same
// crossing point and every pixel goes to exactly one of them.

import { CLIP_HIGH, CLIP_LOW } from "./patches.js";

export async function loadRegions(url = "/shared/regions.json") {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`couldn't load region definitions (${response.status})`);
  return parseRegions(await response.json());
}

/** regions.json -> [{ id, side ("right" | "left": the subject's own), triangles: [[a, b, c], ...] }] */
export function parseRegions(data) {
  return data.regions.map((r) => ({ id: r.id, side: r.side, triangles: r.triangles }));
}

/** Landmarks ({x, y} in 0..1) -> pixel positions [x, y]. */
export function pixelPoints(landmarks, width, height) {
  return landmarks.map((p) => [p.x * width, p.y * height]);
}

/**
 * Call visit(y, xStart, xEnd) for each run of pixels whose centres are inside
 * triangle abc (corners [x, y] in pixels).
 */
export function triangleSpans(a, b, c, height, width, visit) {
  const edges = [];
  for (const [p0, q0] of [[a, b], [b, c], [c, a]]) {
    let p = p0;
    let q = q0;
    if (p[1] > q[1] || (p[1] === q[1] && p[0] > q[0])) {
      p = q0; // measure every edge from its upper end, whichever triangle it's in
      q = p0;
    }
    if (p[1] !== q[1]) edges.push([p[0], p[1], q[0], q[1]]); // a flat edge never crosses a row's centre
  }
  const top = Math.max(0, Math.floor(Math.min(a[1], b[1], c[1])));
  const bottom = Math.min(height - 1, Math.ceil(Math.max(a[1], b[1], c[1])));
  for (let y = top; y <= bottom; y++) {
    const yc = y + 0.5;
    let n = 0;
    let xa = 0;
    let xb = 0;
    for (const [x0, y0, x1, y1] of edges) {
      if (y0 <= yc && yc < y1) {
        const x = x0 + ((yc - y0) / (y1 - y0)) * (x1 - x0);
        if (n === 0) xa = x;
        else xb = x;
        n++;
      }
    }
    if (n !== 2) continue;
    const start = Math.max(0, Math.ceil(Math.min(xa, xb) - 0.5)); // inside when lo <= x + 0.5 < hi
    const end = Math.min(width, Math.ceil(Math.max(xa, xb) - 0.5));
    if (end > start) visit(y, start, end);
  }
}

/** Smallest pixel rectangle holding every region (read back once per frame). */
export function regionsRect(points, regions, width, height) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const region of regions) {
    for (const t of region.triangles) {
      for (const i of t) {
        const [x, y] = points[i];
        minX = Math.min(minX, x); maxX = Math.max(maxX, x);
        minY = Math.min(minY, y); maxY = Math.max(maxY, y);
      }
    }
  }
  const x0 = Math.max(0, Math.floor(minX) - 1);
  const y0 = Math.max(0, Math.floor(minY) - 1);
  const x1 = Math.min(width, Math.ceil(maxX) + 1);
  const y1 = Math.min(height, Math.ceil(maxY) + 1);
  return { x: x0, y: y0, w: Math.max(1, x1 - x0), h: Math.max(1, y1 - y0) };
}

/**
 * Average each region's pixels. `pixels` is RGBA bytes for the rectangle
 * `rect` of a width x height frame (what getImageData returns).
 */
export function averageRegions(pixels, rect, regions, points, width, height) {
  return regions.map((region) => {
    let r = 0, g = 0, b = 0, n = 0, clip = 0;
    const visit = (y, xStart, xEnd) => {
      let o = ((y - rect.y) * rect.w + (xStart - rect.x)) * 4;
      for (let x = xStart; x < xEnd; x++, o += 4) {
        const R = pixels[o], G = pixels[o + 1], B = pixels[o + 2];
        r += R; g += G; b += B; n++;
        const max = Math.max(R, G, B);
        if (max >= CLIP_HIGH || max <= CLIP_LOW) clip++;
      }
    };
    for (const [i, j, k] of region.triangles) triangleSpans(points[i], points[j], points[k], height, width, visit);
    return n
      ? { r: r / n, g: g / n, b: b / n, clipped: clip / n, count: n }
      : { r: 0, g: 0, b: 0, clipped: 0, count: 0 };
  });
}
