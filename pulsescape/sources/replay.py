"""Replay a recording into the viewer through exactly the same code as a live phone.

A recording holds the bytes the phone sent and the time each one reached the
server. Replay reads them back in that order and hands each one to the same
decoder and the same hub as a live connection, waiting between them as long
as the phone did (divided by the speed). So a replay shows what the viewer
would have shown live: same frames, same pipeline, same numbers.

- Replay never records anything (it is not a new session).
- A real phone connecting (or another replay) takes over the viewer at once.
- Long pauses in a recording (the phone page was hidden) are shortened to
  MAX_WAIT_S, so the viewer briefly shows "no frames" and moves on.

Starting in the middle (the viewer's slider): everything a page shows is
worked out from the frames of the last minute at most (the buffers of
pipeline.py, livemap.py and livebelief.py reach back 20, 35 and 60 s). So a
replay asked to start at 2:10 first feeds the minute before 2:10 without
waiting (the "run-up"), and only then says "this is 2:10" and carries on at
the session's pace. The screen then shows what it would have shown at 2:10
of a replay from the start. Seconds are counted from the first FRAME, so
that they run from 0 to the recording's length.
"""

from __future__ import annotations

import asyncio
import heapq
import time
import uuid
from collections.abc import Iterator

from .. import livebelief, livemap, pipeline
from ..patches import load_patches
from ..protocol import ProtocolError, decode_frame
from ..recording.reader import Recording
from ..timing import TimingTracker

MAX_WAIT_S = 3.0
PROGRESS_EVERY = 15  # frames between position updates (~0.5 s)
# How much is fed before the moment a replay starts at: as far back as the longest live buffer looks.
RUN_UP_S = max(pipeline.BUFFER_S, livemap.MAP_BUFFER_S, livebelief.BUFFER_S)


def timeline(rec: Recording, frames_from_ns: int | None = None) -> Iterator[tuple[int, str, object]]:
    """Frames and control messages, merged in the order they reached the server.

    frames_from_ns: leave out the frames that arrived before this time (the control messages all
    stay: there are few, and a camera switch long ago still decides which camera is in use now).
    """
    frames = ((t_ns, "frame", payload) for t_ns, payload in rec.raw_frames(frames_from_ns))
    events = ((e["t_received_ns"], "event", e.get("message", {})) for e in rec.events() if "t_received_ns" in e)
    return heapq.merge(frames, events, key=lambda item: item[0])


def first_frame_ns(rec: Recording) -> int | None:
    """When the recording's first frame reached the server: second 0 of its replay."""
    frames = rec.raw_frames()
    try:
        first = next(frames, None)
    finally:
        frames.close()  # (closes the file now, not whenever Python gets round to it)
    return None if first is None else first[0]


async def replay(rec: Recording, hub, speed: float | None = 1.0, start_s: float = 0.0) -> dict:
    """Feed a recording to the hub. speed=None: as fast as possible (tests).

    start_s: start this many seconds into the recording (see the top of this file).
    """
    patch_ids = rec.patch_ids or [p.id for p in load_patches()]
    hello = rec.meta.get("hello") or {}
    tracker = TimingTracker()
    session_id = f"replay:{rec.name}:{uuid.uuid4().hex[:8]}"
    duration_s = (rec.meta.get("timing") or {}).get("duration_s")
    start_s = max(0.0, float(start_s or 0.0))
    hub.replay_started(session_id, rec.name, hello, patch_ids, tracker, duration_s, speed,
                       regions=rec.meta.get("regions"), start_s=start_s)

    start = time.perf_counter()
    origin_ns = prev_ns = None  # the time in the recording that `start` stands for; the message before this one
    shortened_ns = 0  # time cut out of long pauses
    frames = bad = bad_events = seen = 0
    outcome = "finished"
    running_up = False  # feeding the minute before start_s, without waiting
    try:
        zero_ns = first_frame_ns(rec)
        jump_ns = feed_from_ns = None
        if start_s > 0 and zero_ns is not None:
            jump_ns = zero_ns + int(start_s * 1e9)  # the moment asked for
            feed_from_ns = jump_ns - int(RUN_UP_S * 1e9)  # frames before this can't change what is shown at it
            running_up = True
        for t_ns, kind, item in timeline(rec, feed_from_ns):
            if hub.session_id != session_id:
                outcome = "taken over"  # a phone connected, or another replay started
                break
            if running_up and t_ns >= jump_ns:
                running_up = False
                await hub.replay_caught_up(session_id)  # the moment asked for: show it now
                if hub.session_id != session_id:
                    outcome = "taken over"
                    break
                start, origin_ns, prev_ns = time.perf_counter(), t_ns, t_ns  # the session's pace, from here
            seen += 1
            if running_up:
                if seen % 100 == 0:
                    await asyncio.sleep(0)  # let the server do other work
            else:
                if origin_ns is None:
                    origin_ns = prev_ns = t_ns
                if t_ns - prev_ns > MAX_WAIT_S * 1e9:
                    shortened_ns += t_ns - prev_ns - int(MAX_WAIT_S * 1e9)
                prev_ns = t_ns
                if speed:
                    # Wait until this message is due, as it was during the session.
                    due = start + (t_ns - origin_ns - shortened_ns) / 1e9 / speed
                    if due > time.perf_counter():
                        await asyncio.sleep(due - time.perf_counter())
                        if hub.session_id != session_id:
                            outcome = "taken over"
                            break
                elif frames % 100 == 0:
                    await asyncio.sleep(0)  # let the server do other work

            if kind == "frame":
                try:
                    frame = decode_frame(item, t_ns)  # the recorded arrival time, as live
                except ProtocolError:
                    bad += 1
                    continue
                tracker.add(frame)
                hub.phone_frame(session_id, frame)
                frames += 1
                if frames % PROGRESS_EVERY == 0 and not running_up:
                    hub.replay_progress(session_id, (t_ns - zero_ns) / 1e9)
            else:
                try:
                    _apply_event(item, session_id, hub, tracker)
                except (KeyError, TypeError, ValueError, AttributeError):
                    bad_events += 1  # a damaged event line: skip it, as the live server would have
        if running_up and outcome == "finished":
            await hub.replay_caught_up(session_id)  # asked to start beyond the end: show the end
        if outcome == "finished" and rec.truncated:
            outcome = "truncated"  # the file ends with a cut-off frame (the server stopped mid-write)
    except asyncio.CancelledError:
        outcome = "stopped"
        raise
    except Exception as err:  # e.g. the file became unreadable: report it rather than "finished"
        outcome = "failed"
        print(f"[replay] {rec.name} failed: {err!r}", flush=True)
    finally:
        hub.replay_ended(session_id, outcome)
    return {"recording": rec.name, "frames": frames, "bad": bad, "bad_events": bad_events, "outcome": outcome}


def _apply_event(msg: dict, session_id: str, hub, tracker: TimingTracker) -> None:
    if msg.get("type") == "clock":
        tracker.add_clock_sample(float(msg["rtt_ms"]), float(msg["offset_ms"]))
    elif msg.get("type") == "camera_report":
        hub.phone_camera(session_id, msg)
    elif msg.get("type") == "camera_switch":
        hub.phone_camera_switch(session_id, msg)  # as live: another view starts the buffers afresh
