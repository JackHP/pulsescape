// Encodes one known frame with the PHONE's encoder and prints it as hex.
// tests/test_protocol.py and tests/test_p2_step2.py decode it with the
// server's decoder, so the two sides of the protocol are checked against
// each other. With the argument "noregions" the frame carries no skin
// regions, as the phone page sends with ?regions=0.
import { encodeFrame } from "../web/phone/protocol.js";

const withRegions = process.argv[2] !== "noregions";
const landmarks = new Float32Array(478 * 3).map((_, i) =>
  i % 3 === 2 ? -0.01 * (i % 7) : (i % 100) / 100
);
const transform = Array.from({ length: 16 }, (_, i) => i + 0.5);

const buf = encodeFrame({
  faceFound: true,
  frameIndex: 41,
  presentedFrames: 1234,
  tCallbackMs: 1000.25,
  tCaptureMs: NaN,
  tMediaMs: 33366.667,
  tSendMs: 1012.5,
  processingMs: 11.75,
  width: 720,
  height: 1280,
  landmarks,
  transform,
  patches: [{ r: 180.25, g: 120.5, b: 100.125, clipped: 0.01, count: 5321 }],
  regions: withRegions
    ? [
        { r: 181.5, g: 121.25, b: 99.75, clipped: 0, count: 812 },
        { r: 0, g: 0, b: 0, clipped: 0, count: 0 }, // a region with no pixels (off the picture)
        { r: 200.125, g: 140.5, b: 110.25, clipped: 0.125, count: 4294967295 }, // largest u32
      ]
    : [],
});
process.stdout.write(Buffer.from(buf).toString("hex"));
