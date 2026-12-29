// Averages the skin regions with the PHONE's code on a formula-generated test
// image and prints the results as JSON. tests/test_p2_step1.py does the same
// in Python and compares.
import { readFileSync } from "node:fs";
import { averageRegions, parseRegions, pixelPoints, regionsRect } from "../web/phone/regions.js";

const input = JSON.parse(readFileSync(process.argv[2], "utf8"));
const { width, height } = input;
const points = pixelPoints(input.landmarks.map(([x, y]) => ({ x, y })), width, height);
const regions = parseRegions(input.regions);
const rect = regionsRect(points, regions, width, height);

// Same pixel formula as the Python test (includes values >= 250 and <= 5).
const pixels = new Uint8ClampedArray(rect.w * rect.h * 4);
for (let y = 0; y < rect.h; y++) {
  for (let x = 0; x < rect.w; x++) {
    const X = x + rect.x;
    const Y = y + rect.y;
    const o = (y * rect.w + x) * 4;
    pixels[o] = (X * 7 + Y * 3) % 256;
    pixels[o + 1] = (X * 2 + Y * 5 + 17) % 256;
    pixels[o + 2] = (X ^ Y) % 256;
    pixels[o + 3] = 255;
  }
}
const t0 = performance.now();
const results = averageRegions(pixels, rect, regions, points, width, height);
const ms = performance.now() - t0;
process.stdout.write(JSON.stringify({ rect, ms, results }));
