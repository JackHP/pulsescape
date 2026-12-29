"""Binary message format from phone to server. Must match web/phone/protocol.js.

Per-frame data is binary: a frame is ~7.5 KB this way, about a third of the
JSON size, and quick to unpack. Control messages ("hello" etc.) are JSON text.

Frame message, version 3, all little-endian:

  offset size  field
       0  u8   message type (1 = frame)
       1  u8   protocol version (3; 2 before the motion sensors; 1 before Phase 2)
       2  u16  flags (bit 0: face found)
       4  u32  frame index (phone's processed-frame counter)
       8  u32  presented frames (browser's camera-frame counter, 0 if unknown)
      12  f64  callback time, ms (phone performance.now)
      20  f64  capture time, ms (NaN if absent)
      28  f64  media time, ms (NaN if absent)
      36  f64  send time, ms (phone performance.now)
      44  f32  phone processing time for this frame, ms
      48  u16  number of landmarks N
      50  u16  frame width, px
      52  u16  frame height, px
      54  u16  number of patches P
      56  u16  transform length T (0 or 16)
      58  u16  number of skin regions R (version 1: reserved, always 0)
      60  u16  number of motion-sensor samples M (versions 1 and 2: reserved, always 0)
      62  u16  reserved (0)
      64       N x 3 f32  landmarks x, y, z
               T f32      head-pose matrix, as MediaPipe gives it
               P x {f32 r, f32 g, f32 b, f32 clipped fraction, u32 pixel count}   patches
               R x {f32 r, f32 g, f32 b, f32 clipped fraction, u32 pixel count}   regions (v2)
               M x {f64 time, f32 age, 3 f32 turning, 3 f32 acceleration with gravity,
                    3 f32 acceleration without gravity}                            motion (v3)

Motion samples (version 3) are the PHONE'S OWN movement, from its gyroscope
and accelerometer, as the browser reports them (about 60 a second): the
samples that arrived since the previous frame message, oldest first.
  time      ms on the phone's clock (the same clock as the frame times) when
            the page received the sample
  age       ms between the browser stamping the sample and the page
            receiving it (NaN if the browser doesn't say)
  turning   how fast the phone is rotating, degrees per second, about its
            x axis (to the right of the screen: tilting the top toward or
            away from you), y axis (to the top of the screen: turning left
            or right) and z axis (out of the screen: twisting like a dial),
            in that order: the browser's "alpha, beta, gamma". (Older
            write-ups of the browser interface say alpha is z; on the
            iPhone it is x, measured against gravity's swing in a hand-held
            recording: match 0.99, the other orders at most 0.21.)
  acceleration, m/s^2 along the phone's x, y, z: once including gravity,
            once with gravity taken out by the phone (NaN if not given)
They exist to tell camera shake from pulse: a hand-held, zoomed-in camera
moves the picture far more than a heartbeat changes it. M is 0 when the
sensors are unavailable, not permitted, or switched off (?motion=0).

Patches follow shared/patches.json's order, regions shared/regions.json's.
R is 0 when there's no face, and when the phone page was opened with
?regions=0. Version 2 is version 3 without the motion samples, version 1 is
version 2 without the regions: the server still reads both, so older
recordings replay and analyse as before.
"""

from __future__ import annotations

import struct

import numpy as np

from .frame import MOTION_DTYPE, Frame

MSG_FRAME = 1
VERSION = 3  # what the phone and the simulator send
READABLE_VERSIONS = (1, 2, 3)  # what the server decodes (older recordings stay readable)
FLAG_FACE = 1

HEADER = struct.Struct("<BBHIIddddfHHHHHHHH")
assert HEADER.size == 64

# One record per patch and per region: mean colour, clipped fraction, pixel count.
RECORD_DTYPE = np.dtype(
    [("r", "<f4"), ("g", "<f4"), ("b", "<f4"), ("clipped", "<f4"), ("count", "<u4")]
)
assert RECORD_DTYPE.itemsize == 20
assert MOTION_DTYPE.itemsize == 48


class ProtocolError(ValueError):
    """A message that doesn't follow the format (wrong version, wrong size...)."""


def decode_frame(data: bytes, t_received_ns: int = 0) -> Frame:
    if len(data) < HEADER.size:
        raise ProtocolError(f"message is {len(data)} bytes, shorter than the {HEADER.size}-byte header")
    (
        msg_type, version, flags, frame_index, presented,
        t_callback, t_capture, t_media, t_send, processing_ms,
        n_landmarks, width, height, n_patches, n_transform, n_regions, n_motion, _reserved,
    ) = HEADER.unpack_from(data, 0)
    if msg_type != MSG_FRAME:
        raise ProtocolError(f"unknown message type {msg_type}")
    if version not in READABLE_VERSIONS:
        raise ProtocolError(
            f"phone speaks protocol version {version}, server reads versions "
            f"{', '.join(map(str, READABLE_VERSIONS))}: reload the phone page"
        )
    if version == 1:
        n_regions = 0  # those two bytes were reserved in version 1
    if version < 3:
        n_motion = 0  # ...and these in versions 1 and 2
    if n_transform not in (0, 16):
        raise ProtocolError(f"transform length {n_transform}, expected 0 or 16")
    expected = (
        HEADER.size + 4 * (3 * n_landmarks + n_transform) + RECORD_DTYPE.itemsize * (n_patches + n_regions)
        + MOTION_DTYPE.itemsize * n_motion
    )
    if len(data) != expected:
        raise ProtocolError(
            f"message is {len(data)} bytes but its header describes {expected} "
            f"(version {version}: {n_landmarks} landmarks, {n_transform} transform numbers, "
            f"{n_patches} patches, {n_regions} regions, {n_motion} motion samples)"
        )

    offset = HEADER.size
    landmarks = np.frombuffer(data, "<f4", 3 * n_landmarks, offset).reshape(n_landmarks, 3).copy()
    offset += 12 * n_landmarks
    transform = np.frombuffer(data, "<f4", n_transform, offset).copy() if n_transform else None
    offset += 4 * n_transform
    patches = np.frombuffer(data, RECORD_DTYPE, n_patches, offset)
    offset += RECORD_DTYPE.itemsize * n_patches
    regions = np.frombuffer(data, RECORD_DTYPE, n_regions, offset)
    offset += RECORD_DTYPE.itemsize * n_regions
    motion = np.frombuffer(data, MOTION_DTYPE, n_motion, offset).copy()

    return Frame(
        frame_index=frame_index,
        presented_frames=presented,
        t_callback_ms=t_callback,
        t_capture_ms=t_capture,
        t_media_ms=t_media,
        t_send_ms=t_send,
        processing_ms=processing_ms,
        width=width,
        height=height,
        face_found=bool(flags & FLAG_FACE),
        landmarks=landmarks,
        transform=transform,
        patch_rgb=_rgb(patches),
        patch_clipped=patches["clipped"].copy(),
        patch_count=patches["count"].copy(),
        t_received_ns=t_received_ns,
        region_rgb=_rgb(regions),
        region_clipped=regions["clipped"].copy(),
        region_count=regions["count"].copy(),
        motion=motion,
    )


def _rgb(records: np.ndarray) -> np.ndarray:
    return np.stack([records["r"], records["g"], records["b"]], axis=1).astype(np.float32)


def _records(rgb: np.ndarray, clipped: np.ndarray, count: np.ndarray) -> bytes:
    out = np.zeros(rgb.shape[0], RECORD_DTYPE)
    if len(out):
        out["r"], out["g"], out["b"] = np.asarray(rgb).T
        out["clipped"] = clipped
        out["count"] = count
    return out.tobytes()


def encode_frame(f: Frame) -> bytes:
    """The inverse of decode_frame, always the current version (used by tests and the phone simulator)."""
    n_landmarks = f.landmarks.shape[0]
    transform = f.transform if f.transform is not None else np.zeros(0, np.float32)
    n_patches = f.patch_rgb.shape[0]
    n_regions = f.region_rgb.shape[0]
    header = HEADER.pack(
        MSG_FRAME, VERSION, FLAG_FACE if f.face_found else 0, f.frame_index, f.presented_frames,
        f.t_callback_ms, f.t_capture_ms, f.t_media_ms, f.t_send_ms, f.processing_ms,
        n_landmarks, f.width, f.height, n_patches, transform.size, n_regions, len(f.motion), 0,
    )
    return b"".join(
        [
            header,
            np.ascontiguousarray(f.landmarks, "<f4").tobytes(),
            np.ascontiguousarray(transform, "<f4").tobytes(),
            _records(f.patch_rgb, f.patch_clipped, f.patch_count),
            _records(f.region_rgb, f.region_clipped, f.region_count),
            np.ascontiguousarray(f.motion, MOTION_DTYPE).tobytes(),
        ]
    )
