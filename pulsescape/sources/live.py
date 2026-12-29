"""Live source: frames arriving from the phone over the WebSocket.

Every phone session is recorded automatically (pulsescape/recording/).
"""

from __future__ import annotations

import datetime as dt
import json
import time
import uuid
from collections import OrderedDict
from dataclasses import dataclass, field

from fastapi import WebSocket

from .. import __version__, protocol
from ..hub import HUB
from ..patches import PATCHES_FILE, load_patches
from ..recording.writer import RecordingWriter, new_recording_dir
from ..regions import REGIONS_FILE, load_regions
from ..timing import RateMonitor, TimingTracker, format_timing_report

REPORT_INTERVAL_S = 1.0  # how often the console summary line is printed
# Limits that stop a misbehaving client on the Wi-Fi from filling the disk.
# Real control messages are small (the largest seen, a camera report, is 1.8 KB).
MAX_CONTROL_BYTES = 64_000
MAX_PHONE_CONNECTIONS = 4
_connections = 0


def log(message: str) -> None:
    print(f"[phone] {message}", flush=True)


def describe_hello(hello: dict) -> str:
    cam = hello.get("camera") or {}
    video = hello.get("video") or {}
    tracker = hello.get("tracker") or {}
    ua = hello.get("userAgent", "?")
    return (
        f"hello: camera {cam.get('width')}x{cam.get('height')} @ {cam.get('frameRate')} fps "
        f"(frames {video.get('width')}x{video.get('height')}) | tracker {tracker.get('delegate')} "
        f"mediapipe {tracker.get('mediapipe')} | rVFC {'yes' if hello.get('rvfc') else 'NO'} | {ua}"
    )


def _fmt(value) -> str:
    if value is None:
        return "-"
    if isinstance(value, list):
        return ", ".join(str(v) for v in value)
    if isinstance(value, dict) and "min" in value:
        return f"{value['min']:g}-{value['max']:g}"
    if isinstance(value, float):
        return f"{value:g}"
    return str(value)


def describe_camera_report(report: dict) -> list[str]:
    """Console table of which camera controls Safari offered and what got locked."""
    caps = report.get("capabilities") or {}
    attempts = report.get("attempts") or []
    after = report.get("after") or {}
    locked = sum(a.get("result") == "locked" for a in attempts)
    lines = [f"camera controls: {locked} of {len(attempts)} locked"]
    lines.append(f"  {'control':<18}{'Safari offers':<28}result")
    for a in attempts:
        result = a.get("result", "?") + (f" ({a['detail']})" if a.get("detail") else "")
        lines.append(f"  {a.get('control', '?'):<18}{_fmt(caps.get(a.get('control'))):<28}{result}")
    keys = ("exposureTime", "iso", "colorTemperature", "focusDistance", "zoom", "backgroundBlur")
    now = ", ".join(f"{k} {_fmt(after[k])}" for k in keys if k in after)
    lines.append(
        f"  now {after.get('width')}x{after.get('height')} @ {_fmt(after.get('frameRate'))} fps"
        + (f" | {now}" if now else "")
    )
    if after.get("backgroundBlur"):
        lines.append("  WARNING: Portrait video effect (background blur) is ON; it alters skin pixels.")
    wc = report.get("webcodecs") or {}
    page = (wc.get("window") or {}).get("MediaStreamTrackProcessor")
    worker = (wc.get("worker") or {}).get("MediaStreamTrackProcessor")
    lines.append(f"  WebCodecs MediaStreamTrackProcessor: page {'yes' if page else 'no'}, worker {'yes' if worker else 'no'}")
    lines.append(f"  all capabilities: {', '.join(sorted(caps)) or 'none reported'}")
    return lines


def check_definitions(hello: dict, patch_ids: list[str], region_ids: list[str]) -> list[str]:
    """Console lines if the phone measures different patches or regions than the server expects.

    The frames carry the colours as plain lists, in the order of the phone's
    patches.json / regions.json; a phone page loaded before those files
    changed would send them in a different order, and the numbers would be
    put on the wrong part of the face.
    """
    lines = []
    phone_patches = hello.get("patches")
    if phone_patches is not None and phone_patches != patch_ids:
        lines.append(f"WARNING: phone patches {phone_patches} != server {patch_ids}: reload the phone page")
    phone_regions = hello.get("regions")
    if phone_regions == []:
        lines.append("phone sends no skin regions (page opened with ?regions=0)")
    elif phone_regions is not None and phone_regions != region_ids:
        lines.append(
            f"WARNING: phone regions ({_describe_ids(phone_regions)}) != server shared/regions.json "
            f"({_describe_ids(region_ids)}): reload the phone page"
        )
    return lines


def _describe_ids(ids) -> str:
    """84 ids are too many to print: their number, first and last."""
    if not isinstance(ids, list):
        return "not a list"
    return f"{len(ids)}: {ids[0]}..{ids[-1]}" if ids else "none"


def describe_camera_change(msg: dict) -> str:
    changes = msg.get("changes") or {}
    parts = [f"{k} {_fmt(old)} -> {_fmt(new)}" for k, (old, new) in changes.items()]
    return "camera changed by itself: " + "; ".join(parts)


def describe_motion(msg: dict) -> str:
    """The phone's motion sensors (gyroscope, accelerometer): are they on, and how fast do samples arrive?"""
    status = msg.get("status", "?")
    if status == "on":
        rate = msg.get("rate_hz")
        return "phone motion sensors: on" + (f", {rate:.0f} samples a second" if isinstance(rate, (int, float)) else "")
    reasons = {
        "denied": "not allowed on the phone (Safari asked; reload the page and tap Allow)",
        "unsupported": "this browser has none",
        "silent": "allowed, but no samples are arriving",
        "off": "switched off (?motion=0)",
    }
    detail = f" ({msg['detail']})" if msg.get("detail") else ""
    return f"phone motion sensors: {reasons.get(status, status)}{detail}"


def describe_camera_set(msg: dict) -> str:
    """The owner changed a camera control on the phone (zoom, torch, ...): what was asked and what happened."""
    control, result = msg.get("control", "?"), msg.get("result", "?")
    asked = f"camera control set on the phone: {control} = {_fmt(msg.get('requested'))}"
    if result == "set":
        return f"{asked} (camera now reports {_fmt(msg.get('value'))})"
    if result == "sent":
        return f"{asked} (sent; the browser can't confirm it)"
    if result == "ignored":
        return f"{asked}: IGNORED by the camera (still {_fmt(msg.get('value'))})"
    return f"{asked}: {result}" + (f" ({msg['detail']})" if msg.get("detail") else "")


def describe_camera_switch(msg: dict) -> str:
    """The owner switched camera (or picture size) on the phone, mid-session."""
    s = msg.get("settings") or {}
    facing = {"user": "front", "environment": "rear"}.get(s.get("facingMode"), "facing unknown")
    zoom = f", zoom {_fmt(s['zoom'])}" if "zoom" in s else ""
    return (f"camera switched on the phone: {msg.get('label') or 'unnamed'} ({facing}), "
            f"{s.get('width')}x{s.get('height')} @ {_fmt(s.get('frameRate'))} fps{zoom}")


@dataclass
class PhoneSession:
    """One phone page session: a recording plus its timing, kept across reconnects."""

    session_id: str
    writer: RecordingWriter
    tracker: TimingTracker = field(default_factory=TimingTracker)
    # Connections currently using this session. After a Wi-Fi blip the phone
    # can reconnect before the server notices the old connection died; the
    # files close only when the last one goes.
    active: int = 0


# Recent sessions by id. When Wi-Fi blips and the phone page reconnects (same
# session id in its hello), the recording continues in the same folder, and
# the gap shows up as "lost in transit" frames instead of splitting the file.
_SESSIONS: OrderedDict[str, PhoneSession] = OrderedDict()
MAX_REMEMBERED_SESSIONS = 20


def _now_iso() -> str:
    return dt.datetime.now().isoformat(timespec="seconds")


def _start_or_resume(hello: dict, client: str) -> tuple[PhoneSession, int, bool]:
    """Returns the session, this connection's segment number, and whether it resumed."""
    sid = str(hello.get("session") or uuid.uuid4().hex)
    session = _SESSIONS.get(sid)
    resumed = session is not None
    if resumed:
        if not session.writer.is_open:
            session.writer.open()
    else:
        meta = {
            "note": "Per-frame numbers only (patch and region colours, landmarks, timestamps). No video.",
            "protocol": protocol.VERSION,
            "pulsescape": __version__,
            "session_id": sid,
            "created": _now_iso(),
            "hello": hello,
            "patches": json.loads(PATCHES_FILE.read_text(encoding="utf-8")),
            # The region definitions in use (the frames' region records follow this order).
            "regions": json.loads(REGIONS_FILE.read_text(encoding="utf-8")),
            "camera_report": None,
            "segments": [],
            "timing": None,
        }
        session = PhoneSession(sid, RecordingWriter(new_recording_dir(), meta))
        _SESSIONS[sid] = session
        while len(_SESSIONS) > MAX_REMEMBERED_SESSIONS:
            _SESSIONS.popitem(last=False)
    _SESSIONS.move_to_end(sid)
    session.active += 1
    segments = session.writer.meta["segments"]
    segments.append({"connected": _now_iso(), "client": client, "disconnected": None})
    session.writer.write_meta()
    return session, len(segments) - 1, resumed


def _finish_segment(session: PhoneSession, segment: int) -> None:
    w = session.writer
    w.meta["segments"][segment]["disconnected"] = _now_iso()
    session.active -= 1
    if session.active > 0:  # a newer connection is still recording
        w.write_meta()
        return
    report = session.tracker.report()
    w.update_meta(timing=report)
    w.close()
    for line in format_timing_report(report):
        log(line)
    log(f"recording {w.name}: {w.frames_written} frames, {w.size_bytes() / 1e6:.1f} MB")


async def handle_phone(ws: WebSocket) -> None:
    global _connections
    if _connections >= MAX_PHONE_CONNECTIONS:
        log(f"refused a phone connection: already {_connections} connected")
        await ws.close(code=1013)  # "try again later"
        return
    _connections += 1
    try:
        await _serve_phone(ws)
    finally:
        _connections -= 1


async def _serve_phone(ws: WebSocket) -> None:
    await ws.accept()
    who = ws.client.host if ws.client else "?"
    log(f"connected from {who}")
    patch_ids = [p.id for p in load_patches()]
    region_ids = [r.id for r in load_regions()]
    monitor = RateMonitor(REPORT_INTERVAL_S, patch_ids=patch_ids)
    session: PhoneSession | None = None
    segment = -1
    bad = 0

    async def send_to_phone(message: dict) -> None:
        await ws.send_text(json.dumps(message))

    try:
        while True:
            message = await ws.receive()
            if message["type"] == "websocket.disconnect":
                break
            t_ns = time.time_ns()
            data = message.get("bytes")
            if data is not None:
                try:
                    frame = protocol.decode_frame(data, t_ns)
                except protocol.ProtocolError as err:
                    bad += 1
                    if bad <= 3 or bad % 100 == 0:  # don't flood the console
                        log(f"bad frame #{bad}: {err}")
                    continue
                if session is None:  # frames before any hello: record anyway
                    session, segment, _ = _start_or_resume({}, who)
                    HUB.phone_session(session.session_id, session.writer.name, {}, patch_ids, session.tracker)
                    log(f"recording to {session.writer.dir} (no hello received)")
                session.writer.write_frame(data, t_ns)
                session.tracker.add(frame)
                HUB.phone_frame(session.session_id, frame)
                if session.writer.stopped_reason and session.writer.frames_written % 300 == 0:
                    log(f"WARNING: {session.writer.stopped_reason}")
                summary = monitor.add(frame)
                if summary:
                    for line in summary.splitlines():
                        log(line)
            elif message.get("text") is not None:
                if len(message["text"]) > MAX_CONTROL_BYTES:
                    bad += 1
                    if bad <= 3 or bad % 100 == 0:
                        log(f"ignored an oversized control message ({len(message['text'])} bytes)")
                    continue
                session, segment = await _handle_control(
                    ws, message["text"], t_ns, session, segment, who, patch_ids, region_ids
                )
                if session is not None:  # this page now gets the estimates (a reload replaces the old page)
                    HUB.phone_listener(session.session_id, send_to_phone)
    finally:
        log(f"disconnected ({who})")
        if session is not None:
            if HUB.phone_listeners.get(session.session_id) is send_to_phone:
                HUB.phone_listener(session.session_id, None)
            _finish_segment(session, segment)
            HUB.phone_disconnected(session.session_id, still_active=session.active > 0)


async def _handle_control(
    ws: WebSocket,
    text: str,
    t_ns: int,
    session: PhoneSession | None,
    segment: int,
    who: str,
    patch_ids: list[str],
    region_ids: list[str],
) -> tuple[PhoneSession | None, int]:
    try:
        msg = json.loads(text)
    except ValueError:
        log(f"ignored non-JSON text message: {text[:80]!r}")
        return session, segment
    kind = msg.get("type")

    if kind == "ping":
        # Clock sync: reply at once with the PC's time. The phone works out the
        # round trip and the clock offset and sends them back as "clock".
        await ws.send_text(json.dumps({"type": "pong", "t0": msg.get("t0"), "t1": time.time_ns() / 1e6}))
        return session, segment

    if kind == "hello":
        log(describe_hello(msg))
        for line in check_definitions(msg, patch_ids, region_ids):
            log(line)
        if session is None:
            session, segment, resumed = _start_or_resume(msg, who)
            HUB.phone_session(session.session_id, session.writer.name, msg, patch_ids, session.tracker)
            log(("resuming recording " if resumed else "recording to ") + str(session.writer.dir))
        await ws.send_text(
            json.dumps(
                {
                    "type": "welcome",
                    "server": __version__,
                    "protocol": protocol.VERSION,
                    "recording": session.writer.name,
                }
            )
        )

    if session is not None:
        session.writer.write_event(msg, t_ns)

    if kind == "camera_report":
        for line in describe_camera_report(msg):
            log(line)
        if session is not None:
            session.writer.update_meta(camera_report=msg)
            HUB.phone_camera(session.session_id, msg)
    elif kind == "camera_change":
        log(describe_camera_change(msg))
    elif kind == "camera_set":
        log(describe_camera_set(msg))
    elif kind == "camera_switch":
        log(describe_camera_switch(msg))
        if session is not None:
            HUB.phone_camera_switch(session.session_id, msg)  # another view: the live buffers start afresh
    elif kind == "clock":
        if session is not None:
            session.tracker.add_clock_sample(float(msg["rtt_ms"]), float(msg["offset_ms"]))
    elif kind == "motion":
        log(describe_motion(msg))
    elif kind == "reference":
        log(f"reference heart rate noted on the phone: {_fmt(msg.get('bpm'))} BPM"
            + (f" ({msg['note']})" if msg.get("note") else ""))
    elif kind == "visibility":
        log(f"phone page {msg.get('state')}")
    elif kind == "local_estimate":
        pass  # what the phone's own pulse maths said (web/engine/): kept in the recording, see enginecheck.py
    elif kind == "tour":
        # The phone page going through its modes by itself (web/phone/tour.js, ?tour).
        if msg.get("finished"):
            log("automatic run through the modes: finished")
        else:
            log(f"automatic run: mode {msg.get('step')} of {msg.get('steps')} ({msg.get('name')}), "
                f"{_fmt(msg.get('seconds_each'))} s")
    elif kind == "loop_cost":
        pass  # where the phone's time per frame went (web/phone/cost.js): kept in the recording, see phonecost.py
    elif kind == "mesh_window":
        # Where the face mesh found the face: in the whole picture, or (a face far away) in a
        # square cut-out of it (web/phone/farface.js).
        where = msg.get("found_in")
        place = f"a {where.get('side')} px cut-out of the picture (a far face)" if isinstance(where, dict) else "the whole picture"
        log(f"face found in {place}, {_fmt(msg.get('face_px'))} px wide")
    elif kind == "mesh_aim":
        # The owner tapped the picture to say where the face is (or tapped "Look everywhere").
        log("face search: looking " + ("everywhere again" if msg.get("x") is None else f"where the picture was tapped ({msg.get('x')}, {msg.get('y')})"))
    elif kind != "hello":
        log(f"control message: {kind}")
    return session, segment
