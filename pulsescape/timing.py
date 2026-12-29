"""Frame timing on the server side.

- RateMonitor: the once-a-second console line while live.
- TimingTracker + timing_report(): full statistics for a whole session
  (frame rate, jitter, dropped frames, phone processing, network latency),
  saved into each recording's meta.json.

Why timing matters for rPPG: the pulse is found by looking at how colour
changes over TIME. If frames arrive unevenly or some are missing, and we
don't know exactly when each was captured, the pulse gets smeared or its
frequency (heart rate) comes out wrong. So we measure timing carefully, and
always on the phone's clock.
"""

from __future__ import annotations

import math
import time
from collections.abc import Callable

import numpy as np

from .frame import Frame


class RateMonitor:
    """Collects frames and, about once per interval, returns a one-line summary."""

    def __init__(
        self,
        interval_s: float = 1.0,
        clock: Callable[[], float] = time.monotonic,
        patch_ids: list[str] | None = None,
    ):
        self.interval_s = interval_s
        self._clock = clock
        self.patch_ids = patch_ids or []
        self._frames: list[Frame] = []
        self._last_report = clock()
        self._prev: tuple[int, int] | None = None  # (presented frames, frame index) of last frame

    def add(self, frame: Frame) -> str | None:
        self._frames.append(frame)
        now = self._clock()
        # Need two frames to measure a rate. (The first frame of a session can
        # arrive alone after a long gap while the phone's GPU warms up.)
        if now - self._last_report < self.interval_s or len(self._frames) < 2:
            return None
        self._last_report = now
        frames, self._frames = self._frames, []
        return self._summarize(frames)

    def _summarize(self, frames: list[Frame]) -> str:
        # Frame rate from the PHONE's timestamps: (frames - 1) intervals over
        # the time they span. Arrival times would show Wi-Fi bunching instead.
        ts = [f.timestamp_ms for f in frames if math.isfinite(f.timestamp_ms)]
        span_ms = ts[-1] - ts[0] if len(ts) > 1 else 0.0
        fps = (len(ts) - 1) * 1000.0 / span_ms if span_ms > 0 else 0.0

        # Camera frames the phone never processed (it was still busy with the
        # previous one): the browser's frame counter jumps further than the
        # phone's own frame number (see timing_report for the full split).
        skipped = 0
        for f in frames:
            if f.presented_frames and self._prev is not None and self._prev[0]:
                d_presented = f.presented_frames - self._prev[0]
                d_index = f.frame_index - self._prev[1]
                skipped += max(0, d_presented - d_index)
            self._prev = (f.presented_frames, f.frame_index)

        face_share = sum(f.face_found for f in frames) / len(frames)
        last = frames[-1]
        processing = sum(f.processing_ms for f in frames) / len(frames)
        line = (
            f"{fps:5.1f} fps | face: {'yes' if face_share >= 0.5 else 'no '} ({face_share:4.0%}) | "
            f"{last.landmarks.shape[0]} landmarks | clock: {last.clock} | "
            f"phone {processing:4.1f} ms/frame | {last.width}x{last.height} | skipped {skipped}"
        )
        return "\n".join([line, *self._patch_lines(frames), *self._region_lines(frames)])

    @staticmethod
    def _region_lines(frames: list[Frame]) -> list[str]:
        """Phase 2 skin regions, in one line: how many, and how many pixels each typically has."""
        with_regions = [f for f in frames if f.region_count.size]
        if not with_regions:
            return []
        last = with_regions[-1]
        count = last.region_count
        return [
            f"  regions      {count.size} | median {np.median(count):.0f} px, smallest {count.min()} px | "
            f"clipped {float(np.mean(last.region_clipped)):5.1%}"
        ]

    def _patch_lines(self, frames: list[Frame]) -> list[str]:
        """Average colour of each patch over the interval (frames with a face only)."""
        n = len(self.patch_ids)
        with_patches = [f for f in frames if n and f.patch_rgb.shape[0] == n]
        if not with_patches:
            return []
        rgb = np.mean([f.patch_rgb for f in with_patches], axis=0)
        clipped = np.mean([f.patch_clipped for f in with_patches], axis=0)
        count = np.mean([f.patch_count for f in with_patches], axis=0)
        return [
            f"  {pid:<12} R {r:6.2f}  G {g:6.2f}  B {b:6.2f} | {c / 1000:5.1f}k px | clipped {cl:5.1%}"
            for pid, (r, g, b), c, cl in zip(self.patch_ids, rgb, count, clipped)
        ]


class TimingTracker:
    """Keeps a few numbers per frame for the session's timing report.

    Only small per-frame values are kept (not landmarks), so even an hour-long
    session (~108,000 frames) costs a few MB of memory.
    """

    def __init__(self) -> None:
        self.timestamp_ms: list[float] = []
        self.presented: list[int] = []
        self.frame_index: list[int] = []
        self.processing_ms: list[float] = []
        self.send_ms: list[float] = []
        self.received_ms: list[float] = []
        self.face: list[bool] = []
        self.clocks: dict[str, int] = {}
        self.clock_samples: list[tuple[float, float]] = []  # (round-trip ms, offset ms)

    def add(self, frame: Frame) -> None:
        self.timestamp_ms.append(frame.timestamp_ms)
        self.presented.append(frame.presented_frames)
        self.frame_index.append(frame.frame_index)
        self.processing_ms.append(frame.processing_ms)
        self.send_ms.append(frame.t_send_ms)
        self.received_ms.append(frame.t_received_ns / 1e6)
        self.face.append(frame.face_found)
        self.clocks[frame.clock] = self.clocks.get(frame.clock, 0) + 1

    def add_clock_sample(self, rtt_ms: float, offset_ms: float) -> None:
        """One ping/pong result from the phone: offset = PC clock - phone clock."""
        self.clock_samples.append((rtt_ms, offset_ms))

    def clock_offset_ms(self) -> float | None:
        """Best estimate of (PC clock - phone clock).

        Each ping measures the offset with an error of up to half its round
        trip, so trust the quickest round trips: median offset of the samples
        whose round trip is within 1.5x the fastest one.
        """
        if not self.clock_samples:
            return None
        rtts = np.array([s[0] for s in self.clock_samples])
        offsets = np.array([s[1] for s in self.clock_samples])
        good = rtts <= rtts.min() * 1.5 + 1.0
        return float(np.median(offsets[good]))

    def report(self) -> dict:
        return timing_report(self)

    def tail(self, n: int) -> TimingTracker:
        """A copy holding only the last n frames (and all clock samples)."""
        t = TimingTracker()
        for name in ("timestamp_ms", "presented", "frame_index", "processing_ms", "send_ms", "received_ms", "face"):
            setattr(t, name, getattr(self, name)[-n:])
        t.clock_samples = list(self.clock_samples)
        t.clocks = {}
        return t


def _stats(values: np.ndarray) -> dict:
    if values.size == 0:
        return {}
    return {
        "mean": round(float(values.mean()), 3),
        "std": round(float(values.std()), 3),
        "p5": round(float(np.percentile(values, 5)), 3),
        "p50": round(float(np.percentile(values, 50)), 3),
        "p95": round(float(np.percentile(values, 95)), 3),
        "max": round(float(values.max()), 3),
    }


def timing_report(t: TimingTracker) -> dict:
    """Timing statistics for a session, as a JSON-friendly dict."""
    n = len(t.timestamp_ms)
    if n < 2:
        return {"frames": n}
    ts = np.array(t.timestamp_ms)
    intervals = np.diff(ts)
    duration_s = (ts[-1] - ts[0]) / 1000.0
    median = float(np.median(intervals))

    # Gaps in the phone's capture timestamps: an interval much longer than
    # usual means frames are missing from the sequence, whatever the reason.
    long_gaps = intervals > 1.5 * median
    missing_by_time = int(np.round(intervals[long_gaps] / median).sum() - long_gaps.sum())

    # Why they're missing. Between two frames that arrived:
    #  - the browser's camera-frame counter jumped by d_presented, so
    #    d_presented - 1 camera frames are missing in total;
    #  - the phone's own frame number jumped by d_index, so d_index - 1 of them
    #    were processed but never reached the PC: LOST IN TRANSIT (link down,
    #    or the send buffer was full);
    #  - the rest, d_presented - d_index, the phone never processed because it
    #    was still busy with the previous frame: SKIPPED BY PHONE.
    presented = np.array(t.presented)
    d_index = np.diff(np.array(t.frame_index))
    lost = int(np.clip(d_index - 1, 0, None).sum())
    known = (presented[1:] > 0) & (presented[:-1] > 0)  # 0 = browser didn't say
    skipped = (
        int(np.clip(np.diff(presented)[known] - d_index[known], 0, None).sum()) if known.any() else None
    )
    # Measured on the iPhone: while the phone is busy (e.g. the GPU warming up
    # on the first frame), Safari's frame counter doesn't count the camera
    # frames that go by. So the capture timestamps are the reliable measure:
    # whatever is missing there and wasn't lost in transit was never
    # processed on the phone (phone busy, or the camera paused).
    never_processed = max(0, missing_by_time - lost)

    offset = t.clock_offset_ms()
    latency = None
    if offset is not None:
        # Send (phone clock, shifted to PC clock) -> arrival (PC clock).
        latency = _stats(np.array(t.received_ms) - (np.array(t.send_ms) + offset))

    return {
        "frames": n,
        "duration_s": round(duration_s, 3),
        "fps": round((n - 1) / duration_s, 3) if duration_s > 0 else None,
        "interval_ms": _stats(intervals),
        "jitter_ms": round(float(intervals.std()), 3),
        # Typical jitter: one long gap would otherwise dominate the figure.
        "jitter_ms_excluding_gaps": round(float(intervals[~long_gaps].std()), 3),
        "timestamp_gaps": int(long_gaps.sum()),
        "missing_frames": missing_by_time,
        "lost_in_transit": lost,
        "never_processed": never_processed,
        "skipped_by_phone": skipped,  # what the browser's frame counter saw (may undercount)
        "processing_ms": _stats(np.array(t.processing_ms)),
        "latency_ms": latency,
        "clock_samples": len(t.clock_samples),
        "clock": max(t.clocks, key=t.clocks.get) if t.clocks else None,
        "face_fraction": round(float(np.mean(t.face)), 4),
    }


def format_timing_report(r: dict) -> list[str]:
    """Human-readable lines for the console."""
    if r.get("frames", 0) < 2:
        return [f"timing: only {r.get('frames', 0)} frame(s)"]
    iv, proc, lat = r["interval_ms"], r["processing_ms"], r.get("latency_ms")
    minutes, seconds = divmod(r["duration_s"], 60)
    lines = [
        f"timing: {int(minutes)}m{seconds:04.1f}s, {r['frames']} frames, {r['fps']:.2f} fps "
        f"(clock: {r['clock']}, face found {r['face_fraction']:.1%})",
        f"  frame interval {iv['mean']:.2f} ms, jitter (std) {r['jitter_ms_excluding_gaps']:.2f} ms "
        f"excluding gaps ({r['jitter_ms']:.2f} with), p95 {iv['p95']:.1f} ms, max {iv['max']:.1f} ms",
        f"  missing frames {r['missing_frames']} in {r['timestamp_gaps']} gap(s): "
        f"lost in transit {r['lost_in_transit']}, never processed on phone {r['never_processed']} "
        f"(browser counter saw {r['skipped_by_phone']})",
        f"  phone processing {proc['mean']:.1f} ms/frame (p95 {proc['p95']:.1f})",
    ]
    if lat:
        lines.append(
            f"  network latency p50 {lat['p50']:.1f} ms, p95 {lat['p95']:.1f} ms, max {lat['max']:.1f} ms "
            f"({r['clock_samples']} clock samples)"
        )
    else:
        lines.append("  network latency: unknown (no clock samples)")
    return lines
