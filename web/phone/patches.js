// Skin patches: the average colour of the pixels inside each patch.
//
// A patch is a polygon whose corners follow face landmarks (shared/patches.json),
// so it moves with the face. Averaging thousands of pixels shrinks the
// camera's random noise by about the square root of the pixel count (10,000
// pixels -> ~100x less noise), while the pulse, the same in every pixel,
// survives.
//
// Same pixel rule as pulsescape/patches.py (tests check they agree): a pixel
// belongs to a patch if its CENTRE is inside the polygon. "Clipped" pixels
// are blown out (any channel >= 250) or crushed black (all channels <= 5).

export const CLIP_HIGH = 250;
export const CLIP_LOW = 5;

export async function loadPatches(url = "/shared/patches.json") {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`couldn't load patch definitions (${response.status})`);
  return parsePatches(await response.json());
}

/** Corners become lists of [landmark, weight] pairs (a plain landmark is weight 1). */
export function parsePatches(data) {
  return data.patches.map((p) => ({
    id: p.id,
    mirror: p.mirror,
    corners: p.corners.map((c) => (typeof c === "number" ? [[c, 1]] : c)),
  }));
}

/** Polygon corners in pixels. landmarks: [{x, y}, ...] with x, y in 0..1. */
export function patchPolygon(patch, landmarks, width, height) {
  return patch.corners.map((corner) => {
    let x = 0;
    let y = 0;
    for (const [i, w] of corner) {
      x += w * landmarks[i].x;
      y += w * landmarks[i].y;
    }
    return [x * width, y * height];
  });
}

/**
 * Call visit(y, xStart, xEnd) for each run of pixels whose centres are inside
 * `poly`. For each pixel row, find where the row's centre line crosses the
 * outline; pixels between the 1st and 2nd crossing are inside, and so on.
 */
export function rowSpans(poly, height, width, visit) {
  let minY = Infinity;
  let maxY = -Infinity;
  for (const [, y] of poly) {
    minY = Math.min(minY, y);
    maxY = Math.max(maxY, y);
  }
  const top = Math.max(0, Math.floor(minY));
  const bottom = Math.min(height - 1, Math.ceil(maxY));
  const n = poly.length;
  const xs = [];
  for (let y = top; y <= bottom; y++) {
    const yc = y + 0.5;
    xs.length = 0;
    for (let k = 0; k < n; k++) {
      const [x0, y0] = poly[k];
      const [x1, y1] = poly[(k + 1) % n];
      if ((y0 <= yc) !== (y1 <= yc)) xs.push(x0 + ((yc - y0) / (y1 - y0)) * (x1 - x0));
    }
    xs.sort((a, b) => a - b);
    for (let j = 0; j + 1 < xs.length; j += 2) {
      const start = Math.max(0, Math.ceil(xs[j] - 0.5));
      const end = Math.min(width, Math.ceil(xs[j + 1] - 0.5));
      if (end > start) visit(y, start, end);
    }
  }
}

/** Smallest pixel rectangle that holds every polygon (read once per frame). */
export function regionFor(polys, width, height) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const poly of polys) {
    for (const [x, y] of poly) {
      minX = Math.min(minX, x); maxX = Math.max(maxX, x);
      minY = Math.min(minY, y); maxY = Math.max(maxY, y);
    }
  }
  const x0 = Math.max(0, Math.floor(minX) - 1);
  const y0 = Math.max(0, Math.floor(minY) - 1);
  const x1 = Math.min(width, Math.ceil(maxX) + 1);
  const y1 = Math.min(height, Math.ceil(maxY) + 1);
  return { x: x0, y: y0, w: Math.max(1, x1 - x0), h: Math.max(1, y1 - y0) };
}

/**
 * Average each polygon's pixels. `pixels` is RGBA bytes for the rectangle
 * `region` of a width x height frame (what getImageData returns).
 */
export function averagePatches(pixels, region, polys, width, height) {
  return polys.map((poly) => {
    let r = 0, g = 0, b = 0, n = 0, clip = 0;
    rowSpans(poly, height, width, (y, xStart, xEnd) => {
      let o = ((y - region.y) * region.w + (xStart - region.x)) * 4;
      for (let x = xStart; x < xEnd; x++, o += 4) {
        const R = pixels[o], G = pixels[o + 1], B = pixels[o + 2];
        r += R; g += G; b += B; n++;
        const max = Math.max(R, G, B);
        if (max >= CLIP_HIGH || max <= CLIP_LOW) clip++;
      }
    });
    return n
      ? { r: r / n, g: g / n, b: b / n, clipped: clip / n, count: n }
      : { r: 0, g: 0, b: 0, clipped: 0, count: 0 };
  });
}
