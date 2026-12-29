"""The hub connects the live phone session to the PC viewer pages.

- The phone handler (sources/live.py) tells the hub when a session starts,
  sends each frame, and reports status (camera locks, disconnects).
- Viewer pages connect to /ws/viewer. A few times a second the hub runs the
  live pipeline and sends every viewer the latest results.

One source at a time is shown: the most recently started (or resumed) phone
session, or a replay. Every session keeps its own buffer of recent frames
(even while another is shown), so the numbers for a session depend only on
that session's frames, exactly like a replay of its recording.

A viewer can also ask for a replay of a recording (sources/replay.py). The
replay feeds the hub exactly like a phone; a phone connecting takes over,
and when a replay ends while a phone is still connected, the view returns
to the phone. A replay can start in the middle of its recording (the
viewer's slider): it first feeds the minute before that moment, and nothing
is sent to the viewers until it has ("catching up").

Results never outlive their source: a result that was being computed when
the source changed (takeover, disconnect, method switch) is thrown away.

Each session also keeps what the believability check needs (livebelief.py):
before the whole-face heart rate is shown as a clear pulse, the hub asks
whether the skin regions support it (blood's colours, all parts of the face
in step, not the rhythm of the face's movement). The verdict travels in the
results message as "belief".

Phase 2: each session also keeps a pulse-map buffer (livemap.py). About
once a second the hub computes the map (signal/maps.py) and sends it as a
"map" message, under the same rules. Viewers can save the latest confident
map as a baseline and choose one to compare against (baseline.py).
"""

from __future__ import annotations

import asyncio
import json
import math
import time
from collections import OrderedDict

from fastapi import WebSocket

from .livebelief import LiveBelief, add_belief, another_view, facing_of, shown
from .livemap import LiveMap, map_from_snapshot, regions_check
from .pipeline import LivePipeline, compute
from .signal.analyze import FACE
from .signal.methods import METHODS
from .timing import TimingTracker, timing_report

UPDATE_INTERVAL_S = 0.5
MAP_EVERY = 2  # pulse map: every 2nd update (about once a second)
TIMING_FRAMES = 300  # timing stats over the last ~10 s
STALE_S = 2.0  # connected but no new frames for this long: say so instead of repeating old numbers
SEND_TIMEOUT_S = 2.0  # a viewer that can't take a message this fast is dropped
MAX_PIPELINES = 6  # sessions whose recent frames are kept
LIVE_STATES = ("connected", "replaying")
BAD_NAME = "baseline names: 1-40 letters, digits, spaces, - or _, starting with a letter or digit"


class Hub:
    def __init__(self, clock=time.monotonic) -> None:
        self.clock = clock
        self.reset()

    def reset(self) -> None:
        self.viewers: set[WebSocket] = set()
        self.session_id: str | None = None  # the source on screen
        self.pipelines: OrderedDict[str, LivePipeline] = OrderedDict()
        self.tracker: TimingTracker | None = None
        self.method = "pos"
        self.status: dict = {"type": "status", "phone": "waiting"}
        self.generation = 0  # goes up whenever the source on screen or its state changes
        self.live: dict | None = None  # the latest real phone session, to return to after a replay
        self.replay_task: asyncio.Task | None = None
        self._replay_lock = asyncio.Lock()
        self.replay_run = 0  # counts replays started (a jump within a recording is one): tells a page the moment changed
        self.catching_up: str | None = None  # the replay session now feeding the minute before the moment it starts at
        self._handing_over = False  # a replay is being stopped only because another starts at once
        self._tasks: set[asyncio.Task] = set()
        self.maps: dict[str, LiveMap] = {}  # Phase 2 pulse-map buffers, same sessions as self.pipelines
        self.beliefs: dict[str, LiveBelief] = {}  # believability buffers, same sessions again
        self.facing: dict[str, str | None] = {}  # which way each session's camera faces (front/rear), if known
        self.baseline_name: str | None = None  # the baseline the viewers compare against
        self.last_map: dict | None = None  # the map on screen if it has a heartbeat, for "save as baseline"
        # The phone page of each live session, so the estimate can be shown where the operator is looking.
        self.phone_listeners: dict[str, object] = {}  # session id -> async function taking one dict
        self._regions = None

    @property
    def regions(self):
        if self._regions is None:
            from .regions import load_regions

            self._regions = load_regions()
        return self._regions

    @property
    def pipeline(self) -> LivePipeline | None:
        return self.pipelines.get(self.session_id) if self.session_id else None

    def _pipeline_for(self, session_id: str, patch_ids: list[str]) -> LivePipeline:
        pipe = self.pipelines.get(session_id)
        if pipe is None:
            pipe = self.pipelines[session_id] = LivePipeline(patch_ids)
            self.maps[session_id] = LiveMap(self.regions)
            self.beliefs[session_id] = LiveBelief(self.regions)
        self.pipelines.move_to_end(session_id)
        while len(self.pipelines) > MAX_PIPELINES:
            oldest = next(iter(self.pipelines))
            if oldest == session_id:
                break
            del self.pipelines[oldest]
            self.maps.pop(oldest, None)
            self.beliefs.pop(oldest, None)
            self.facing.pop(oldest, None)
        return pipe

    def _show(self, session_id: str, status: dict) -> None:
        self.session_id = session_id
        self.status = status
        self.generation += 1
        self._push_status()

    # --- called by the phone handler --------------------------------------------

    def phone_session(self, session_id: str, recording: str, hello: dict, patch_ids: list[str], tracker) -> None:
        self.live = {"session_id": session_id, "recording": recording, "hello": hello,
                     "patch_ids": patch_ids, "tracker": tracker, "connected": True}
        self._pipeline_for(session_id, patch_ids)  # a reconnect keeps its data; a new page load starts fresh
        self.facing.setdefault(session_id, facing_of(hello))  # (a reconnect keeps what a camera switch said since)
        if hello:  # (frames before any hello: nothing to check yet)
            self.maps[session_id].regions_ok, self.maps[session_id].regions_reason = regions_check(hello)
            self.beliefs[session_id].regions_ok = self.maps[session_id].regions_ok
        self.tracker = tracker
        self._show(session_id, {
            "type": "status",
            "phone": "connected",
            "recording": recording,
            "simulated": bool(hello.get("simulated")),
            "device": _device(hello),
            "patches": patch_ids,
            "camera": self.status.get("camera") if self.status.get("recording") == recording else None,
        })

    def phone_listener(self, session_id: str, send) -> None:
        """send: an async function that delivers one small dict to that session's phone page (None = gone)."""
        if send is None:
            self.phone_listeners.pop(session_id, None)
        else:
            self.phone_listeners[session_id] = send

    def phone_frame(self, session_id: str, frame) -> None:
        pipe = self.pipelines.get(session_id)
        if pipe is not None and pipe.add(frame):  # repeated/out-of-order frames don't count as fresh
            pipe.last_frame_at = self.clock()
        live_map = self.maps.get(session_id)
        if live_map is not None and live_map.add(frame):
            live_map.last_frame_at = self.clock()
        belief = self.beliefs.get(session_id)
        if belief is not None:
            belief.add(frame)

    def phone_camera_switch(self, session_id: str, msg: dict) -> None:
        """The phone switched camera mid-session (also called by a replay, at the recorded moment).

        From front to rear or back (or when it can't be told) the picture shows another view,
        usually another face: the holder's against the subject's. Everything learned so far
        belongs to the old picture, so the three buffers start afresh and a result still being
        computed from the old picture is thrown away. The display then says "collecting" for
        about 5 s instead of showing the old view's rate (measured: it did so for about 18 s).
        A switch on the same side (another picture size or lens) keeps everything.
        """
        before, after = self.facing.get(session_id), facing_of(msg)
        self.facing[session_id] = after
        if not another_view(before, after):
            return
        for buffers in (self.pipelines, self.maps, self.beliefs):
            if session_id in buffers:
                buffers[session_id].new_picture()
        if session_id == self.session_id:
            self.generation += 1

    def phone_camera(self, session_id: str, report: dict) -> None:
        if session_id != self.session_id:
            return
        attempts = report.get("attempts") or []
        self.status["camera"] = {
            "locked": [a.get("control") for a in attempts if a.get("result") == "locked"],
            "not_locked": [a.get("control") for a in attempts if a.get("result") != "locked"],
            "portrait_blur": bool((report.get("after") or {}).get("backgroundBlur")),
        }
        self._push_status()

    def phone_disconnected(self, session_id: str, still_active: bool) -> None:
        if self.live and self.live["session_id"] == session_id and not still_active:
            self.live["connected"] = False
        if session_id == self.session_id and not still_active:
            self.status["phone"] = "disconnected"
            self.generation += 1
            self._push_status()

    # --- called by a replay (sources/replay.py) ------------------------------------

    def replay_started(self, session_id, recording, hello, patch_ids, tracker, duration_s, speed,
                       regions=None, start_s: float = 0.0) -> None:
        """regions: the regions.json stored in the recording (checked against this server's).
        start_s: where in the recording it starts (0 = from the first frame)."""
        # A replay that has ended leaves its last view on screen. Once another starts, its buffers are
        # of no use (and a slider being dragged starts many).
        for old in [s for s in self.pipelines if s.startswith("replay:") and s != session_id]:
            self._forget(old)
        self.replay_run += 1
        self.catching_up = session_id if start_s > 0 else None
        self._pipeline_for(session_id, patch_ids)
        self.facing[session_id] = facing_of(hello)
        self.maps[session_id].regions_ok, self.maps[session_id].regions_reason = regions_check(hello, regions)
        self.beliefs[session_id].regions_ok = self.maps[session_id].regions_ok
        self.tracker = tracker
        self._show(session_id, {
            "type": "status",
            "phone": "replaying",
            "recording": recording,
            "simulated": bool(hello.get("simulated")),
            "device": f"{_device(hello)}, recorded",
            "patches": patch_ids,
            "camera": None,
            "replay": {"duration_s": duration_s, "speed": speed, "position_s": round(start_s, 1),
                       "run": self.replay_run},
        })

    def _forget(self, session_id: str) -> None:
        for kept in (self.pipelines, self.maps, self.beliefs, self.facing):
            kept.pop(session_id, None)

    def replay_progress(self, session_id: str, position_s: float) -> None:
        if session_id == self.session_id and "replay" in self.status:
            self.status["replay"]["position_s"] = round(position_s, 1)

    async def replay_caught_up(self, session_id: str) -> None:
        """A replay that started in the middle has fed the minute before that moment.

        What the pages show for it is worked out and sent now, not at the next
        half-second tick: a slider being dragged is then followed closely.
        """
        if self.catching_up == session_id:
            self.catching_up = None
        if session_id != self.session_id:
            return
        for step in (self.update, self.update_map):
            try:
                await step()
            except Exception as err:  # as in run(): one bad update must not end the replay
                print(f"[replay] the first update after a jump failed: {err!r}", flush=True)

    def replay_ended(self, session_id: str, outcome: str) -> None:
        """outcome: finished, truncated (file cut off at the end), stopped, failed or taken over."""
        if self.catching_up == session_id:
            self.catching_up = None
        if session_id != self.session_id:
            self._forget(session_id)  # something else took over the view: free this buffer
            return
        if self._handing_over:
            return  # another replay starts at once and takes the view: nothing to say in between
        if self.live and self.live["connected"]:
            live = {k: v for k, v in self.live.items() if k != "connected"}
            self.phone_session(**live)  # back to the phone that is still connected
            return
        self.status["phone"] = {"stopped": "replay stopped", "failed": "replay failed"}.get(outcome, "replay finished")
        self.status["replay"]["outcome"] = outcome
        self.generation += 1
        self._push_status()

    async def start_replay(self, name: str, speed: float | None, start_s: float = 0.0) -> str | None:
        """Start replaying a recording by name; returns an error message or None.
        start_s: seconds into the recording to start at (the slider; sources/replay.py)."""
        from .recording.reader import list_recordings
        from .sources import live
        from .sources.replay import replay

        recs = {r.name: r for r in list_recordings()}  # only names from recordings/, never a path
        if name not in recs:
            return f"no recording called {name!r}"
        if name in {s.writer.name for s in live._SESSIONS.values() if s.active > 0}:
            return f"{name} is still being recorded; replay it after the phone disconnects"
        async with self._replay_lock:  # one start/stop at a time, so no replay is ever lost track of
            self._handing_over = True  # (the one running, if any, ends without a word: see replay_ended)
            try:
                await self._stop_replay_locked()
            finally:
                self._handing_over = False
            self.replay_task = asyncio.create_task(replay(recs[name], self, speed, start_s))
        return None

    async def stop_replay(self) -> None:
        async with self._replay_lock:
            await self._stop_replay_locked()

    async def _stop_replay_locked(self) -> None:
        task, self.replay_task = self.replay_task, None
        if task is not None and not task.done():
            task.cancel()
            await asyncio.wait({task})  # wait for it to finish, without swallowing our own cancellation

    async def shutdown(self) -> None:
        await self.stop_replay()
        for task in list(self._tasks):
            task.cancel()

    # --- viewers -------------------------------------------------------------------

    async def viewer(self, ws: WebSocket) -> None:
        await ws.accept()
        self.viewers.add(ws)
        try:
            await ws.send_text(json.dumps(self.status))
            await ws.send_text(json.dumps(self.baselines_message()))
            while True:
                msg = json.loads(await ws.receive_text())
                kind = msg.get("type")
                if kind == "set_method" and msg.get("method") in METHODS:
                    self.method = msg["method"]
                elif kind in ("save_baseline", "use_baseline"):
                    if kind == "save_baseline":
                        error = await asyncio.to_thread(self.save_baseline, msg.get("name"))
                    else:
                        error = self.use_baseline(msg.get("name"))
                    if error:
                        await ws.send_text(json.dumps({"type": "error", "message": error}))
                    else:
                        await self.broadcast(self.baselines_message())  # every viewer sees the new list
                elif kind == "replay":
                    speed = msg.get("speed", 1.0)
                    if not isinstance(speed, (int, float)) or not 0.1 <= speed <= 100:
                        speed = 1.0
                    start_s = msg.get("start_s", 0.0)  # the slider: where in the recording to start
                    if (not isinstance(start_s, (int, float)) or isinstance(start_s, bool)
                            or not math.isfinite(start_s) or start_s < 0):
                        start_s = 0.0
                    error = await self.start_replay(str(msg.get("recording")), float(speed), float(start_s))
                    if error:
                        await ws.send_text(json.dumps({"type": "error", "message": error}))
                elif kind == "stop_replay":
                    await self.stop_replay()
        except Exception:  # disconnect or bad message: just drop this viewer
            pass
        finally:
            self.viewers.discard(ws)

    async def broadcast(self, message: dict) -> None:
        try:
            text = json.dumps(message, allow_nan=False)  # NaN is not valid JSON: browsers reject it
        except ValueError:
            print(f"[viewer] refused to send a {message.get('type')} message containing NaN", flush=True)
            text = json.dumps({"type": message.get("type", "results"), "status": "error", "method": self.method,
                               "recording": message.get("recording"), "reason": "could not compute"})
        await asyncio.gather(*(self._send(ws, text) for ws in list(self.viewers)))

    async def _send(self, ws: WebSocket, text: str) -> None:
        try:
            await asyncio.wait_for(ws.send_text(text), SEND_TIMEOUT_S)
        except Exception:  # gone, or too slow: one stuck page must not hold up the others
            self.viewers.discard(ws)

    def _push_status(self) -> None:
        self._push(dict(self.status))

    def _push(self, message: dict) -> None:
        """Send to all viewers without waiting (from code that isn't async)."""
        try:
            task = asyncio.get_running_loop().create_task(self.broadcast(message))
        except RuntimeError:  # no event loop (e.g. called from a plain test)
            return
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)

    async def update(self) -> dict | None:
        """Run the pipeline once and send the results to all viewers."""
        pipe = self.pipeline
        listener = self.phone_listeners.get(self.session_id) if self.status.get("phone") == "connected" else None
        if pipe is None or not (self.viewers or listener):
            return None
        if self.status.get("phone") not in LIVE_STATES:
            return None  # viewers keep the last results, and the status tells them the source has gone
        if self.catching_up == self.session_id:
            return None  # a replay is still feeding the minute before the moment it starts at
        recording = self.status.get("recording")
        idle = None if pipe.last_frame_at is None else self.clock() - pipe.last_frame_at
        if idle is None or idle > STALE_S:
            # Connected but silent (screen locked, page in the background, camera
            # not started yet): nothing new to compute.
            result = {"type": "results", "status": "no_frames", "method": self.method, "recording": recording,
                      "idle_s": None if idle is None else round(idle, 1)}
            await self.broadcast(result)
            await self._tell_phone(listener, result)
            return result
        generation, method = self.generation, self.method
        belief = self.beliefs.get(self.session_id)
        belief_snap = belief.snapshot() if belief is not None else None  # copies, taken together
        result = await asyncio.to_thread(_compute_believed, pipe.snapshot(), method, belief, belief_snap)
        if self.generation != generation or self.method != method:
            return None  # the source or method changed while computing: these numbers are out of date
        if self.tracker is not None and len(self.tracker.timestamp_ms) > 1:
            r = timing_report(self.tracker.tail(TIMING_FRAMES))
            result["timing"] = {
                "fps": r.get("fps"),
                "jitter_ms": r.get("jitter_ms_excluding_gaps"),
                "missing_frames": r.get("missing_frames"),
                "latency_p50_ms": (r.get("latency_ms") or {}).get("p50"),
                "processing_ms": (r.get("processing_ms") or {}).get("mean"),
            }
        result["phone"] = self.status.get("phone")
        result["recording"] = recording
        if "replay" in self.status:
            result["replay"] = dict(self.status["replay"])
        await self.broadcast(result)
        await self._tell_phone(listener, result)
        return result

    async def _tell_phone(self, listener, result: dict) -> None:
        if listener is None:
            return
        try:
            await listener(estimate_for_phone(result))
        except Exception:  # the phone went away mid-send: its handler tidies up
            pass

    # --- Phase 2: the pulse map ------------------------------------------------------

    async def update_map(self) -> dict | None:
        """Run the map maths once and send the map to all viewers.

        Same honesty rules as update(): nothing is sent for a source that has
        gone or gone quiet (the results message already says so, and the
        viewer dims the last map), and a map computed for a source that has
        since changed is thrown away.
        """
        live_map = self.maps.get(self.session_id) if self.session_id else None
        if live_map is None or not self.viewers:
            return None
        if self.status.get("phone") not in LIVE_STATES:
            return None
        if self.catching_up == self.session_id:
            return None  # as in update()
        idle = None if live_map.last_frame_at is None else self.clock() - live_map.last_frame_at
        if idle is None or idle > STALE_S:
            return None
        recording = self.status.get("recording")
        base = {"type": "map", "recording": recording, "phone": self.status.get("phone")}
        hold = live_map.hold()
        if hold is not None:
            # No map from this source at all (its frames carry no regions we know), or
            # none right now (face lost, partly out of view): the viewer says why and
            # dims the last map, as for the heart rate.
            self.last_map = None
            message = {**base, **hold, "landmarks": None, "baseline": None}
            await self.broadcast(message)
            return message
        generation = self.generation
        snap = live_map.snapshot()  # a copy, taken here so new frames can't change it mid-computation
        result = await asyncio.to_thread(map_from_snapshot, snap, self.regions)
        if self.generation != generation:
            return None  # the source changed while computing
        landmarks = None
        if live_map.landmarks is not None:
            landmarks = [[round(float(v), 4) for v in point] for point in live_map.landmarks]
        message = {**result, **base, "landmarks": landmarks, "baseline": self._baseline_compare(result)}
        # Only the map on screen can be saved, and only if it has a heartbeat.
        self.last_map = ({**result, "recording": recording, "session": self.session_id}
                         if result.get("status") == "ok" and result.get("bpm") is not None else None)
        await self.broadcast(message)
        return message

    def _baseline_compare(self, result: dict) -> dict | None:
        if self.baseline_name is None or result.get("status") != "ok" or result.get("bpm") is None:
            return None
        from .baseline import compare, load_baseline

        try:
            return {"name": self.baseline_name, "compare": compare(result, load_baseline(self.baseline_name))}
        except FileNotFoundError:  # deleted since it was chosen: stop comparing, and say so
            print(f"[map] baseline {self.baseline_name!r} is gone; comparison off", flush=True)
            self.baseline_name = None
            self._push(self.baselines_message())
        except Exception as err:  # unreadable for a moment (being re-saved?): skip this map only
            print(f"[map] baseline {self.baseline_name!r} not readable now: {err!r}", flush=True)
        return None

    def baselines_message(self) -> dict:
        from .baseline import list_baselines

        return {"type": "baselines", "items": list_baselines(), "active": self.baseline_name}

    def save_baseline(self, name: str) -> str | None:
        """Save the latest confident map of the source on screen; returns an error or None."""
        from .baseline import save_baseline

        if not _good_name(name):
            return BAD_NAME
        last = self.last_map
        if last is None or last.get("session") != self.session_id:
            return "no current map with a heartbeat to save (the map needs about 20 s of steady face)"
        meta = {"recording": last["recording"], "device": self.status.get("device"),
                "simulated": bool(self.status.get("simulated")), "saved_at": time.strftime("%Y-%m-%d %H:%M:%S")}
        try:
            save_baseline({k: v for k, v in last.items() if k not in ("recording", "session")}, name, meta)
        except (OSError, ValueError) as err:  # refused name, disk full...: tell the page, keep it connected
            return f"couldn't save the baseline: {err}"
        return None

    def use_baseline(self, name: str | None) -> str | None:
        from .baseline import load_baseline

        if name is None:
            self.baseline_name = None
            return None
        if not _good_name(name):
            return BAD_NAME
        try:
            load_baseline(name)
        except FileNotFoundError:
            return f"no baseline called {name!r}"
        except Exception as err:
            return f"baseline {name!r} can't be used: {err}"
        self.baseline_name = name
        return None

    async def run(self) -> None:
        """Background task: update the viewers every UPDATE_INTERVAL_S, the map every MAP_EVERY updates."""
        tick = 0
        while True:
            await asyncio.sleep(UPDATE_INTERVAL_S)
            tick += 1
            try:
                await self.update()
            except Exception as err:  # never let one bad update stop the loop
                print(f"[viewer] update failed: {err!r}", flush=True)
            if tick % MAP_EVERY == 0:
                try:
                    await self.update_map()
                except Exception as err:
                    print(f"[map] update failed: {err!r}", flush=True)


def _compute_believed(snap, method, belief, belief_snap) -> dict:
    """The heart rate, then the check on it (both in the worker thread)."""
    return add_belief(compute(snap, method), belief, belief_snap)


def estimate_for_phone(result: dict) -> dict:
    """The few numbers of a results message that the phone page shows while aiming.

    bpm and clarity are livebelief.shown's rate and word. The rate is the
    tracker's whenever there is one; the word is "clear" (the 10 s window's
    rate is out of the noise, believed, and agrees with it), "likely" (the
    tracker is sure of it) or "best guess" ("why" then holds the main
    doubt), and for a source
    without skin regions "weak" or "unclear" (the 10 s window's own rate).
    bpm None = no rate at all ("problem" says why). A best guess can come
    while the window pipeline is still collecting. snr_db is the 10 s
    window's, given when that window has a say in the word.

    For the split numeral (web/ui/numeral.js): "reading" is the newest 10 s
    window's own rate, whenever that window is usable (the numeral's lower
    half), and "source" says where bpm comes from: "tracker" (followed over
    the last minute: the upper half) or "window" (only the 10 s reading).
    """
    out = {"type": "estimate", "status": result.get("status"), "bpm": None, "snr_db": None,
           "clarity": None, "why": None, "problem": result.get("problem"), "reading": None, "source": None}
    if result.get("status") == "warming_up":
        out["seconds"], out["needed"] = result.get("seconds"), result.get("needed")
    face = (result.get("series") or {}).get(FACE) or {}
    if result.get("status") == "ok" and result.get("valid") and not result.get("problem") and face.get("bpm") is not None:
        out["reading"] = face["bpm"]
    show = result.get("shown") or shown(result)
    if show["bpm"] is not None:
        out["bpm"], out["clarity"], out["why"], out["source"] = show["bpm"], show["word"], show["why"], show["source"]
        if show["source"] == "window" or show["word"] == "clear":
            out["snr_db"] = ((result.get("series") or {}).get(FACE) or {}).get("snr_db")
    return out


def _good_name(name) -> bool:
    """Baseline names become file names: keep them plain (baseline.py checks again)."""
    return (isinstance(name, str) and 0 < len(name) <= 40 and name[0].isascii() and name[0].isalnum()
            and all(c.isascii() and (c.isalnum() or c in " -_") for c in name))


def _device(hello: dict) -> str:
    if hello.get("simulated"):
        return f"simulator ({hello.get('simulated_bpm')} BPM)"
    ua = hello.get("userAgent", "")
    if "iPhone" in ua and "Version/" in ua:
        return "iPhone Safari " + ua.split("Version/")[1].split()[0]
    return ua[:40] or "unknown"


HUB = Hub()
