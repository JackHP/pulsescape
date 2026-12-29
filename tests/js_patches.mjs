// Averages patches with the PHONE's code on a formula-generated test image and
// prints the results as JSON. tests/test_step4.py does the same in Python.
import { readFileSync } from "node:fs";
import { averagePatches, parsePatches, patchPolygon, regionFor } from "../web/phone/patches.js";

const input = JSON.parse(readFileSync(process.argv[2], "utf8"));
const { width, height } = input;
const landmarks = input.landmarks.map(([x, y]) => ({ x, y }));
const polys = parsePatches(input.patches).map((p) => patchPolygon(p, landmarks, width, height));
const region = regionFor(polys, width, height);

// Same pixel formula as the Python test (includes values >= 250 and <= 5).
const pixels = new Uint8ClampedArray(region.w * region.h * 4);
for (let y = 0; y < region.h; y++) {
  for (let x = 0; x < region.w; x++) {
    const X = x + region.x;
    const Y = y + region.y;
    const o = (y * region.w + x) * 4;
    pixels[o] = (X * 7 + Y * 3) % 256;
    pixels[o + 1] = (X * 2 + Y * 5 + 17) % 256;
    pixels[o + 2] = (X ^ Y) % 256;
    pixels[o + 3] = 255;
  }
}
process.stdout.write(JSON.stringify({ region, results: averagePatches(pixels, region, polys, width, height) }));
