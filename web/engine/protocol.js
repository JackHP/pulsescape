// Read one binary frame message: the reverse of web/phone/protocol.js (encodeFrame), and the
// JavaScript twin of decode_frame in pulsescape/protocol.py, which documents the byte layout.
//
// Why the phone decodes its own message: the pulse maths on the phone (web/engine/) is fed
// with exactly the bytes the PC server would get, so both see the same numbers (colours as
// 32-bit floats, and so on) and can be compared frame for frame. The same decoder reads a
// recording's frames.bin for the check in tools/engine_replay.mjs.
const MSG_FRAME = 1;
const READABLE_VERSIONS = [1, 2, 3];
const HEADER_BYTES = 64;
const RECORD_BYTES = 20; // one patch or region: f32 r, g, b, clipped fraction, u32 pixel count
const MOTION_BYTES = 48;
const FLAG_FACE = 1;

/**
 * data: ArrayBuffer or Uint8Array of one message. Throws an Error on anything malformed.
 * Returns {faceFound, timestampMs, clock, width, height, nLandmarks, landmarks (Float32Array
 * 3 per point: x, y as fractions of the picture, z), patchRgb / regionRgb (Float32Array 3 per
 * record), patchCount / regionCount (Float64Array)}.
 */
export function decodeFrame(data) {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  if (bytes.byteLength < HEADER_BYTES) throw new Error(`message is ${bytes.byteLength} bytes, shorter than the header`);
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (v.getUint8(0) !== MSG_FRAME) throw new Error(`unknown message type ${v.getUint8(0)}`);
  const version = v.getUint8(1);
  if (!READABLE_VERSIONS.includes(version)) throw new Error(`protocol version ${version} is not readable here`);
  const flags = v.getUint16(2, true);
  const tCallback = v.getFloat64(12, true);
  const tCapture = v.getFloat64(20, true);
  const tMedia = v.getFloat64(28, true);
  const nLandmarks = v.getUint16(48, true);
  const width = v.getUint16(50, true);
  const height = v.getUint16(52, true);
  const nPatches = v.getUint16(54, true);
  const nTransform = v.getUint16(56, true);
  const nRegions = version === 1 ? 0 : v.getUint16(58, true); // those bytes were reserved in version 1
  const nMotion = version < 3 ? 0 : v.getUint16(60, true);
  if (nTransform !== 0 && nTransform !== 16) throw new Error(`transform length ${nTransform}, expected 0 or 16`);
  const expected = HEADER_BYTES + 4 * (3 * nLandmarks + nTransform) + RECORD_BYTES * (nPatches + nRegions) + MOTION_BYTES * nMotion;
  if (bytes.byteLength !== expected) throw new Error(`message is ${bytes.byteLength} bytes but its header describes ${expected}`);

  let o = HEADER_BYTES;
  const landmarks = new Float32Array(3 * nLandmarks);
  for (let i = 0; i < 3 * nLandmarks; i++) landmarks[i] = v.getFloat32(o + 4 * i, true);
  o += 12 * nLandmarks + 4 * nTransform;
  const records = (count) => {
    const rgb = new Float32Array(3 * count);
    const pixels = new Float64Array(count);
    for (let k = 0; k < count; k++, o += RECORD_BYTES) {
      rgb[3 * k] = v.getFloat32(o, true);
      rgb[3 * k + 1] = v.getFloat32(o + 4, true);
      rgb[3 * k + 2] = v.getFloat32(o + 8, true);
      pixels[k] = v.getUint32(o + 16, true);
    }
    return [rgb, pixels];
  };
  const [patchRgb, patchCount] = records(nPatches);
  const [regionRgb, regionCount] = records(nRegions);
  // When was the frame captured? The camera's own capture time if the browser gives it, else
  // the frame's position in the video stream, else when our callback ran (pulsescape/frame.py).
  const clock = Number.isFinite(tCapture) ? "captureTime" : Number.isFinite(tMedia) ? "mediaTime" : "callback";
  const timestampMs = clock === "captureTime" ? tCapture : clock === "mediaTime" ? tMedia : tCallback;
  return { faceFound: (flags & FLAG_FACE) !== 0, timestampMs, clock, width, height, nLandmarks, landmarks,
           patchRgb, patchCount, regionRgb, regionCount };
}
