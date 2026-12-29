"""Live pulse map: keep the last ~35 s of region colours for a session.

The hub feeds every frame in (like the Phase 1 pipeline); about once a
second it takes a snapshot and runs the map maths (signal/maps.py) on it in
a worker thread. Same door rules as the Phase 1 pipeline: frames with bad or
repeated timestamps are refused, so they can't make old data look fresh;
a big jump backwards means the phone's clock restarted and the buffer
starts again.

Per frame we also keep what the confidence model needs and only the frame
itself knows: how much each region faces the camera (from the landmarks)
and how much the face moved since the last frame. The latest landmarks are
kept for the 3D view.
"""

from __future__ import annotations

import json
import math
from collections import deque
from dataclasses import dataclass

import numpy as np

from .frame import Frame
from .regions import Region

MAP_BUFFER_S = 35.0  # a little more than the 30 s the map uses
MAX_FRAMES = int(MAP_BUFFER_S * 120)
CLOCK_RESET_MS = 1000.0
FACE_LOST_S = 1.0  # as the Phase 1 pipeline: no new map once usable frames stopped this long ago
NO_REGIONS = "this source sends no skin-region colours (recorded before Phase 2?)"


def regions_check(hello: dict, recorded: dict | None = None) -> tuple[bool | None, str | None]:
    """Does a source measure this server's regions? (ok, reason): ok None = can't tell yet.

    hello: the phone's hello (its "regions" list of ids). recorded: for a
    replay, the regions.json stored in the recording, compared by content, so
    a regenerated regions.json with the same ids can't paint numbers onto the
    wrong parts of the face.
    """
    from .regions import REGIONS_FILE

    current = json.loads(REGIONS_FILE.read_text(encoding="utf-8"))
    ids = [r["id"] for r in current["regions"]]
    sent = hello.get("regions") if isinstance(hello, dict) else None
    if sent == []:
        return False, "the phone page was opened with ?regions=0"
    if sent is not None and sent != ids:
        return False, "the phone measures different regions than this server's regions.json (reload the phone page)"
    if recorded is not None and recorded != current:
        return False, "recorded with a different regions.json than this server's"
    return (True, None) if sent is not None else (None, None)


@dataclass
class MapSnapshot:
    t_ms: np.ndarray  # (N,)
    rgb: np.ndarray  # (N, R, 3)
    count: np.ndarray  # (N, R)
    clipped: np.ndarray  # (N, R)
    usable: np.ndarray  # (N,)
    facing: np.ndarray  # (N, R)
    motion: np.ndarray  # (N,)


class LiveMap:
    def __init__(self, regions: list[Region]):
        self.regions = regions
        self._frames: deque = deque(maxlen=MAX_FRAMES)
        self._last_t: float | None = None
        self._last_face: np.ndarray | None = None  # previous frame's landmarks, for the movement
        self.landmarks: np.ndarray | None = None  # latest face, for the 3D view
        self.last_frame_at: float | None = None
        # Does this source measure OUR regions? Set by the hub from the hello (and, for a
        # replay, the recording's stored regions.json): True, False, or None = can't tell.
        self.regions_ok: bool | None = None
        self.regions_reason: str | None = None  # why not, in plain words
        self.face_frames = 0  # frames with a face
        self.region_frames = 0  # ... that also carried colours for our regions
        self.last_usable_t: float | None = None  # phone time of the newest frame the map can use
        self.problem = "no face yet"  # why the newest frames can't be used

    def add(self, frame: Frame) -> bool:
        """Add a frame. False if refused (bad, repeated or out-of-order timestamp)."""
        t = float(frame.timestamp_ms)
        if not math.isfinite(t):
            return False
        if self._last_t is not None and t <= self._last_t:
            if t < self._last_t - CLOCK_RESET_MS:
                self._frames.clear()  # the phone's clock restarted
                self._last_face = None
                self.last_usable_t = None
            else:
                return False
        r = len(self.regions)
        rgb = getattr(frame, "region_rgb", np.zeros((0, 3), np.float32))
        count = getattr(frame, "region_count", np.zeros(0, np.uint32))
        clipped = getattr(frame, "region_clipped", np.zeros(0, np.float32))
        face = bool(frame.face_found and frame.landmarks is not None and len(frame.landmarks) >= 468
                    and np.isfinite(frame.landmarks).all())  # a broken landmark: treat as no face
        shaped = rgb.shape == (r, 3) and count.shape == (r,) and clipped.shape == (r,)
        usable = bool(face and shaped and np.isfinite(rgb).all() and (rgb > 0).all() and (count > 0).all())
        if face:
            self.face_frames += 1
            self.region_frames += shaped
        if usable:
            self.last_usable_t = t
        elif not face:
            self.problem = "face lost"
        elif not shaped:
            self.problem = "no region colours in the frames"
        else:  # the map needs every region measured in a frame (signal/maps.py)
            self.problem = "part of the face out of view or hidden"
        facing = np.zeros(r)
        motion = math.nan  # unknown (first frame, or no face before or now): the map maths ignores it
        if face:
            from .confidence import face_motion, region_facing

            lm = np.asarray(frame.landmarks, np.float64)
            facing = np.asarray(region_facing(lm, self.regions, frame.width, frame.height), float)
            if self._last_face is not None and self._last_face.shape == lm.shape:
                motion = float(face_motion(np.stack([self._last_face, lm]), frame.width, frame.height)[1])
            self.landmarks = np.asarray(frame.landmarks, np.float32)
        self._last_face = lm if face else None
        if not usable:
            rgb = np.full((r, 3), np.nan, np.float32)
            count = np.zeros(r, np.uint32)
            clipped = np.zeros(r, np.float32)
        self._frames.append((t, rgb, count, clipped, usable, facing, motion))
        self._last_t = t
        while self._frames and t - self._frames[0][0] > MAP_BUFFER_S * 1000:
            self._frames.popleft()
        return True

    def new_picture(self) -> None:
        """The camera was switched to another view: the frames kept show the old picture
        (often another face). Forget them; the map starts collecting again."""
        self._frames.clear()  # (the last frame's time is kept: the clock goes on)
        self._last_face = None
        self.landmarks = None
        self.last_usable_t = None
        self.problem = "no face yet"

    def no_regions(self) -> str | None:
        """Why this source can't give a map at all, or None."""
        if self.regions_ok is False:
            return self.regions_reason or NO_REGIONS
        if self.face_frames and not self.region_frames:
            return NO_REGIONS  # faces, but never with region colours: an older phone page or recording
        return None

    def hold(self) -> dict | None:
        """A reason not to send a new map now (the start of a map message), or None to compute one."""
        reason = self.no_regions()
        if reason:
            return {"status": "no_regions", "reason": reason}
        if self.last_usable_t is not None and self._last_t - self.last_usable_t > FACE_LOST_S * 1000:
            return {"status": "paused", "reason": self.problem}
        return None

    def compute(self, window_s: float | None = None) -> dict:
        """The map of the frames kept so far (signal/maps.py), or status no_regions."""
        reason = self.no_regions()
        if reason:
            return {"status": "no_regions", "reason": reason}
        return map_from_snapshot(self.snapshot(), self.regions, window_s)

    def snapshot(self) -> MapSnapshot:
        r = len(self.regions)
        if not self._frames:
            z = np.zeros(0)
            return MapSnapshot(z, np.zeros((0, r, 3)), np.zeros((0, r)), np.zeros((0, r)), np.zeros(0, bool),
                               np.zeros((0, r)), z)
        t, rgb, count, clipped, usable, facing, motion = zip(*self._frames)
        return MapSnapshot(np.array(t), np.array(rgb, np.float64), np.array(count), np.array(clipped),
                           np.array(usable), np.array(facing), np.array(motion))


def map_from_snapshot(snap: MapSnapshot, regions, window_s: float | None = None) -> dict:
    """Run the map maths on a snapshot. Safe in a worker thread (the snapshot is a copy)."""
    from .signal.maps import compute_map

    extra = {} if window_s is None else {"window_s": window_s}
    return compute_map(snap.t_ms, snap.rgb, snap.count, snap.usable, regions,
                       clipped=snap.clipped, facing=snap.facing, motion=snap.motion, **extra)


def map_of_recording(rec, at_s: float | None = None) -> tuple[dict, LiveMap]:
    """The map a viewer would have shown `at_s` seconds into a recording (default: at its end).

    The frames go through exactly the same LiveMap as live frames do, so this
    is the live map, computed later.
    """
    from .regions import load_regions

    live_map = LiveMap(load_regions())
    live_map.regions_ok, live_map.regions_reason = regions_check(rec.meta.get("hello") or {}, rec.meta.get("regions"))
    start = None
    for frame in rec.frames():
        t = float(frame.timestamp_ms)
        if start is None and math.isfinite(t):
            start = t
        if at_s is not None and start is not None and t - start > at_s * 1000:
            break
        live_map.add(frame)
    return live_map.compute(), live_map
