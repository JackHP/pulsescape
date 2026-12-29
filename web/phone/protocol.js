// Binary per-frame message, version 3. Must match pulsescape/protocol.py,
// which documents the byte layout. Little-endian throughout (the iPhone and PC
// both are, which is why the Float32Array copies below are safe).
//
// Version 2 adds the skin regions (Phase 2): after the patch records come the
// region records, same 20-byte layout, and header offset 58 holds how many.
// Version 3 adds the phone's own movement (motion.js): after the regions come
// the motion-sensor samples received since the previous frame, 48 bytes
// each, and header offset 60 holds how many.

export const MSG_FRAME = 1;
export const PROTOCOL_VERSION = 3;
export const HEADER_BYTES = 64;
export const RECORD_BYTES = 20; // one patch or region: f32 r, g, b, clipped fraction, u32 pixel count
export const MOTION_BYTES = 48; // one motion sample: f64 time, f32 age, 3 x f32 turning, 2 x (3 x f32) acceleration
export const MAX_MOTION = 512; // a frame message never carries more samples than this (8 s at 60 a second)

/**
 * @param {object} f
 * @param {boolean} f.faceFound
 * @param {number} f.frameIndex, f.presentedFrames
 * @param {number} f.tCallbackMs, f.tCaptureMs, f.tMediaMs, f.tSendMs  (NaN when unknown)
 * @param {number} f.processingMs, f.width, f.height
 * @param {Float32Array|null} f.landmarks  x,y,z repeated (length 3N)
 * @param {ArrayLike<number>|null} f.transform  16 numbers or null
 * @param {Array<{r,g,b,clipped,count}>} f.patches
 * @param {Array<{r,g,b,clipped,count}>} [f.regions]  in shared/regions.json order; [] = none sent
 * @param {Array<{t,age,rot,accG,acc}>} [f.motion]  motion.js samples since the last frame; [] = none
 * @returns {ArrayBuffer}
 */
export function encodeFrame(f) {
  const nLandmarks = f.landmarks ? f.landmarks.length / 3 : 0;
  const nTransform = f.transform ? 16 : 0;
  const patches = f.patches ?? [];
  const regions = f.regions ?? [];
  const motion = (f.motion ?? []).slice(-MAX_MOTION); // if there are too many, the newest are kept
  const size =
    HEADER_BYTES + 4 * (3 * nLandmarks + nTransform) + RECORD_BYTES * (patches.length + regions.length) +
    MOTION_BYTES * motion.length;
  const buf = new ArrayBuffer(size);
  const v = new DataView(buf);

  v.setUint8(0, MSG_FRAME);
  v.setUint8(1, PROTOCOL_VERSION);
  v.setUint16(2, f.faceFound ? 1 : 0, true);
  v.setUint32(4, f.frameIndex >>> 0, true);
  v.setUint32(8, f.presentedFrames >>> 0, true);
  v.setFloat64(12, f.tCallbackMs, true);
  v.setFloat64(20, f.tCaptureMs, true);
  v.setFloat64(28, f.tMediaMs, true);
  v.setFloat64(36, f.tSendMs, true);
  v.setFloat32(44, f.processingMs, true);
  v.setUint16(48, nLandmarks, true);
  v.setUint16(50, f.width, true);
  v.setUint16(52, f.height, true);
  v.setUint16(54, patches.length, true);
  v.setUint16(56, nTransform, true);
  v.setUint16(58, regions.length, true);
  v.setUint16(60, motion.length, true);
  // bytes 62-63 reserved, already zero

  let o = HEADER_BYTES;
  if (nLandmarks) {
    new Float32Array(buf, o, 3 * nLandmarks).set(f.landmarks);
    o += 12 * nLandmarks;
  }
  if (nTransform) {
    new Float32Array(buf, o, 16).set(f.transform);
    o += 64;
  }
  for (const p of patches) {
    writeRecord(v, o, p);
    o += RECORD_BYTES;
  }
  for (const p of regions) {
    writeRecord(v, o, p);
    o += RECORD_BYTES;
  }
  for (const m of motion) {
    v.setFloat64(o, m.t, true);
    v.setFloat32(o + 8, m.age, true);
    for (let k = 0; k < 3; k++) {
      v.setFloat32(o + 12 + 4 * k, m.rot[k], true);
      v.setFloat32(o + 24 + 4 * k, m.accG[k], true);
      v.setFloat32(o + 36 + 4 * k, m.acc[k], true);
    }
    o += MOTION_BYTES;
  }
  return buf;
}

function writeRecord(v, o, p) {
  v.setFloat32(o, p.r, true);
  v.setFloat32(o + 4, p.g, true);
  v.setFloat32(o + 8, p.b, true);
  v.setFloat32(o + 12, p.clipped, true);
  v.setUint32(o + 16, p.count >>> 0, true);
}
