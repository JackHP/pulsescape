"""The Frame: everything measured from one camera frame, as every module sees it.

Sources (live phone, recording replay, later video files) all produce Frames,
so signal processing never needs to know where the numbers came from.
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field

import numpy as np


# One sample of the phone's own movement (gyroscope + accelerometer), as sent
# with protocol version 3. pulsescape/protocol.py explains each field.
MOTION_DTYPE = np.dtype(
    [("t_ms", "<f8"), ("age_ms", "<f4"), ("rot", "<f4", (3,)), ("acc_g", "<f4", (3,)), ("acc", "<f4", (3,))]
)


def _no_motion() -> np.ndarray:
    return np.zeros(0, MOTION_DTYPE)


def _no_rgb() -> np.ndarray:
    return np.zeros((0, 3), np.float32)


def _no_clipped() -> np.ndarray:
    return np.zeros(0, np.float32)


def _no_count() -> np.ndarray:
    return np.zeros(0, np.uint32)


@dataclass
class Frame:
    frame_index: int  # phone's count of frames it processed
    presented_frames: int  # browser's count of camera frames shown; gaps = frames the phone skipped
    t_callback_ms: float  # phone clock (performance.now) when the frame callback ran
    t_capture_ms: float  # when the camera captured it (rVFC captureTime); NaN if Safari doesn't say
    t_media_ms: float  # position in the video stream (rVFC mediaTime, in ms); NaN if absent
    t_send_ms: float  # phone clock just before sending
    processing_ms: float  # time the phone spent on this frame (tracking, later averaging)
    width: int  # frame size in pixels
    height: int
    face_found: bool
    landmarks: np.ndarray  # (N, 3) float32. x, y: 0..1 across the image; z: relative depth
    transform: np.ndarray | None  # (16,) float32 head-pose matrix exactly as MediaPipe gives it
    patch_rgb: np.ndarray  # (P, 3) float32 mean R, G, B per skin patch (from step 4)
    patch_clipped: np.ndarray  # (P,) float32 fraction of patch pixels blown out or black
    patch_count: np.ndarray  # (P,) uint32 number of pixels averaged
    t_received_ns: int = 0  # server wall clock when it arrived (diagnostics only)
    # Phase 2: the same three numbers for every skin region of shared/regions.json,
    # in that file's order. Empty (R = 0) for protocol v1 frames, frames without
    # a face, and a phone page opened with ?regions=0.
    region_rgb: np.ndarray = field(default_factory=_no_rgb)  # (R, 3) float32 mean R, G, B
    region_clipped: np.ndarray = field(default_factory=_no_clipped)  # (R,) float32
    region_count: np.ndarray = field(default_factory=_no_count)  # (R,) uint32 pixels averaged
    # Phase 3: the phone's own movement since the previous frame message
    # (MOTION_DTYPE records, oldest first). Empty before protocol v3, and
    # when the sensors are unavailable, not permitted or switched off.
    motion: np.ndarray = field(default_factory=_no_motion)

    @property
    def clock(self) -> str:
        """Name of the phone clock that `timestamp_ms` comes from."""
        if math.isfinite(self.t_capture_ms):
            return "captureTime"
        if math.isfinite(self.t_media_ms):
            return "mediaTime"
        return "callback"

    @property
    def timestamp_ms(self) -> float:
        """Best estimate of when this frame was captured, in ms on the phone.

        Signal processing always uses this, never the arrival time at the PC:
        Wi-Fi delivers packets in bursts, which would smear the pulse timing.
        Preference order:
          1. captureTime: when the camera sensor captured the frame (best).
          2. mediaTime: the frame's position in the video stream (very good).
          3. when our callback ran: includes the phone's processing jitter.
        """
        if math.isfinite(self.t_capture_ms):
            return self.t_capture_ms
        if math.isfinite(self.t_media_ms):
            return self.t_media_ms
        return self.t_callback_ms
