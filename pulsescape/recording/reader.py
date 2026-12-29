"""Read recordings back: frames, events, timing, CSV export, and the skin-region
series the pulse map is computed from (load_region_series).

The same decoder as live (pulsescape/protocol.py) turns the stored bytes
into Frames, so a recording behaves exactly like the session did.
"""

from __future__ import annotations

import csv
import json
import math
from collections.abc import Iterator
from dataclasses import dataclass
from pathlib import Path

import numpy as np

from .. import config
from ..frame import Frame
from ..protocol import ProtocolError, decode_frame
from ..timing import TimingTracker, timing_report
from .writer import RECORD_HEADER


class Recording:
    def __init__(self, directory: Path):
        self.dir = Path(directory)
        meta_file = self.dir / "meta.json"
        if not meta_file.is_file():
            raise FileNotFoundError(f"{self.dir} is not a recording (no meta.json)")
        self.meta: dict = json.loads(meta_file.read_text(encoding="utf-8"))
        self.truncated = False  # set if frames.bin ends with a cut-off record
        self.undecodable = 0

    @property
    def name(self) -> str:
        return self.dir.name

    @property
    def patch_ids(self) -> list[str]:
        return [p["id"] for p in (self.meta.get("patches") or {}).get("patches", [])]

    @property
    def region_ids(self) -> list[str]:
        """Skin region ids, in the order the frames carry them ([] before Phase 2)."""
        return [r["id"] for r in (self.meta.get("regions") or {}).get("regions", [])]

    def raw_frames(self, from_ns: int | None = None) -> Iterator[tuple[int, bytes]]:
        """(server receive time ns, payload bytes) for each stored frame.

        from_ns: frames that reached the server before this time are passed over
        without reading their bytes (a replay that starts in the middle).
        """
        path = self.dir / "frames.bin"
        if not path.is_file():
            return
        with open(path, "rb") as f:
            while True:
                header = f.read(RECORD_HEADER.size)
                if not header:
                    return
                if len(header) < RECORD_HEADER.size:
                    self.truncated = True
                    return
                length, t_received_ns = RECORD_HEADER.unpack(header)
                if from_ns is not None and t_received_ns < from_ns:
                    f.seek(length, 1)  # only its time was wanted
                    continue
                payload = f.read(length)
                if len(payload) < length:
                    self.truncated = True
                    return
                yield t_received_ns, payload

    def frames(self) -> Iterator[Frame]:
        for t_received_ns, payload in self.raw_frames():
            try:
                yield decode_frame(payload, t_received_ns)
            except ProtocolError:
                self.undecodable += 1

    def events(self) -> Iterator[dict]:
        """Each control message as recorded: {"t_received_ns": ..., "message": {...}}."""
        path = self.dir / "events.jsonl"
        if not path.is_file():
            return
        with open(path, encoding="utf-8") as f:
            for line in f:
                try:
                    yield json.loads(line)
                except ValueError:
                    continue  # a cut-off last line after a crash

    def references(self) -> list[dict]:
        """Reference heart rates noted for this recording (a watch, an oximeter, a counted pulse).

        Each: {"bpm": ..., "t_ms": phone-clock time it was noted at, or None if
        it was added afterwards for the recording as a whole, "note": text}.
        They are what an estimate can be scored against; without one, a
        heart rate read from a difficult recording can't be called right or wrong.
        """
        out = []
        for event in self.events():
            m = event.get("message", {})
            if m.get("type") != "reference":
                continue
            try:
                bpm = float(m["bpm"])
            except (KeyError, TypeError, ValueError):
                continue
            if not 20 <= bpm <= 250:
                continue
            t = m.get("t_ms")
            out.append({"bpm": bpm, "t_ms": float(t) if isinstance(t, (int, float)) else None,
                        "note": str(m.get("note") or "")})
        return out

    def timing(self) -> dict:
        """Recompute the timing report from the files (works even after a crash)."""
        tracker = TimingTracker()
        for frame in self.frames():
            tracker.add(frame)
        for event in self.events():
            m = event.get("message", {})
            if m.get("type") == "clock":
                tracker.add_clock_sample(m["rtt_ms"], m["offset_ms"])
        return timing_report(tracker)

    def export_csv(self, out: Path) -> int:
        """One row per frame: timing columns, then R, G, B, clipped, pixels per patch.

        Landmarks are left out (1,434 numbers per frame); read them in Python
        with Recording(...).frames() if needed.
        """
        ids = self.patch_ids
        columns = [
            "frame_index", "presented_frames", "timestamp_ms", "clock", "t_capture_ms", "t_media_ms",
            "t_callback_ms", "t_send_ms", "t_received_ms", "processing_ms", "face_found", "width", "height",
        ]
        for pid in ids:
            columns += [f"{pid}_r", f"{pid}_g", f"{pid}_b", f"{pid}_clipped", f"{pid}_pixels"]
        rows = 0
        with open(out, "w", newline="", encoding="utf-8") as f:
            w = csv.writer(f)
            w.writerow(columns)
            for fr in self.frames():
                row = [
                    fr.frame_index, fr.presented_frames, _num(fr.timestamp_ms), fr.clock,
                    _num(fr.t_capture_ms), _num(fr.t_media_ms), _num(fr.t_callback_ms), _num(fr.t_send_ms),
                    f"{fr.t_received_ns / 1e6:.3f}", f"{fr.processing_ms:.2f}", int(fr.face_found),
                    fr.width, fr.height,
                ]
                if fr.patch_rgb.shape[0] == len(ids):
                    for k in range(len(ids)):
                        r, g, b = fr.patch_rgb[k]
                        row += [f"{r:.4f}", f"{g:.4f}", f"{b:.4f}", f"{fr.patch_clipped[k]:.5f}", int(fr.patch_count[k])]
                else:
                    row += [""] * (5 * len(ids))
                w.writerow(row)
                rows += 1
        return rows

    def summary(self) -> dict:
        timing = self.meta.get("timing") or {}
        hello = self.meta.get("hello") or {}
        size = sum(f.stat().st_size for f in self.dir.iterdir() if f.is_file())
        return {
            "name": self.name,
            "duration_s": timing.get("duration_s"),
            "frames": timing.get("frames"),
            "size_mb": size / 1e6,
            "segments": len(self.meta.get("segments", [])),
            "phone": _short_agent(hello.get("userAgent", "")),
            "simulated": bool(hello.get("simulated")),
        }


@dataclass
class RegionSeries:
    """Skin-region colours over time from a recording: the input of the pulse map maths.

    One row per recorded frame, in recording order, usable or not, so the
    times stay the phone's own timeline; `usable` says which rows to use.
    A region "not measured" in a frame (no face, or it had no pixels, e.g.
    outside the picture) has NaN colour and clipped fraction and 0 pixels.
    """

    region_ids: list[str]  # the recording's regions.json order (columns below)
    t_ms: np.ndarray  # (N,) float64 phone capture times (Frame.timestamp_ms)
    rgb: np.ndarray  # (N, R, 3) float64 mean R, G, B per region
    count: np.ndarray  # (N, R) uint32 pixels averaged
    clipped: np.ndarray  # (N, R) float64 fraction of pixels blown out or black
    usable: np.ndarray  # (N,) bool: face found and every region measured
    landmarks: np.ndarray | None = None  # (N, L, 3) float32, NaN rows without a face; only if asked


def load_region_series(rec: Recording, landmarks: bool = False) -> RegionSeries:
    """Read every frame's region averages (and, if asked, its landmarks: ~6 KB a frame).

    Raises ValueError for a recording without regions (made before Phase 2).
    """
    ids = rec.region_ids
    if not ids:
        raise ValueError(f"{rec.name} has no skin-region data (recorded before Phase 2, protocol v1)")
    r = len(ids)
    t, rgb, count, clipped, usable, faces = [], [], [], [], [], []
    for f in rec.frames():
        t.append(f.timestamp_ms)
        if f.face_found and f.region_rgb.shape[0] == r:
            measured = f.region_count > 0
            rgb.append(np.where(measured[:, None], f.region_rgb, np.nan))
            clipped.append(np.where(measured, f.region_clipped, np.nan))
            count.append(f.region_count)
            usable.append(bool(measured.all()))
        else:  # no face, or the phone sent no regions (?regions=0) or a different set
            rgb.append(np.full((r, 3), np.nan))
            clipped.append(np.full(r, np.nan))
            count.append(np.zeros(r, np.uint32))
            usable.append(False)
        if landmarks:
            faces.append(f.landmarks if f.face_found else None)
    n = len(t)
    series = RegionSeries(
        region_ids=ids,
        t_ms=np.array(t, np.float64),
        rgb=np.array(rgb, np.float64).reshape(n, r, 3),
        count=np.array(count, np.uint32).reshape(n, r),
        clipped=np.array(clipped, np.float64).reshape(n, r),
        usable=np.array(usable, bool),
    )
    if landmarks:
        size = max((len(lm) for lm in faces if lm is not None), default=0)
        series.landmarks = np.full((n, size, 3), np.nan, np.float32)
        for i, lm in enumerate(faces):
            if lm is not None and len(lm) == size:
                series.landmarks[i] = lm
    return series


def _num(x: float) -> str:
    return f"{x:.3f}" if math.isfinite(x) else ""


def _short_agent(ua: str) -> str:
    if "iPhone" in ua and "Version/" in ua:
        return "iPhone Safari " + ua.split("Version/")[1].split()[0]
    return ua[:40]


def list_recordings(root: Path | None = None) -> list[Recording]:
    root = root or config.RECORDINGS_DIR
    if not root.is_dir():
        return []
    out = []
    for d in sorted(root.iterdir()):
        if (d / "meta.json").is_file():
            out.append(Recording(d))
    return out


def resolve(name_or_path: str) -> Recording:
    """Accept a folder name inside recordings/ or any path."""
    p = Path(name_or_path)
    if not p.is_dir():
        p = config.RECORDINGS_DIR / name_or_path
    return Recording(p)
