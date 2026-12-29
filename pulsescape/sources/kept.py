"""Recordings the phone kept for itself, handed over afterwards.

Away from the PC (outdoors, no Wi-Fi) the phone page still measures, and
keeps what it would have sent: the very same frame messages and control
messages, in pieces of about a second ("chunks"), in the browser's own
storage on the phone (web/phone/keep.js). Numbers only, never video, as
always. Back in reach of the PC, the page sends the chunks here one after
the other and this module writes them out as an ordinary recording, with the
same writer the live path uses. So `analyze`, `timing`, `map` and the rest
read it like any other.

    GET  /api/kept                     "is the PC there?" (the page then sends by itself)
    POST /api/kept/<session>/<n>       chunk number n (0, 1, 2, ...) as bytes
    POST /api/kept/<session>/finish    {"frames": ..., "chunks": ...}

A chunk is the four bytes "PSK1" followed by records:

    u8   kind: 1 = a frame message (pulsescape/protocol.py), 2 = a control
         message (JSON as UTF-8 text)
    u32  payload length in bytes                     (little-endian)
    f64  the phone's clock when it kept the record, milliseconds since 1970
    ...  payload

How it stays whole:
- The recording is built in recordings/.incoming/<session>/ and moved to its
  real name only at "finish", once the phone's count of frames and chunks
  matches what arrived. Until then it is not a recording to anything else.
- The phone deletes its copy only after "finish" was answered with a name.
- Chunks must come in order. One sent twice (the answer got lost) is
  acknowledged and not written twice. If this server was restarted in
  between, it answers "expected chunk 0" and the phone begins again.
- A session already handed over (the answer to "finish" got lost) is
  recognised by its id and not written a second time.

Where a live recording has the PC's clock at arrival, these have the phone's
clock at the moment of keeping. There are no network delays to measure, so
the timing report says nothing about latency.
"""

from __future__ import annotations

import datetime as dt
import json
import os
import re
import shutil
import struct
from dataclasses import dataclass, field
from pathlib import Path

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse

from .. import __version__, config, protocol
from ..patches import PATCHES_FILE
from ..recording.writer import RecordingWriter, new_recording_dir
from ..regions import REGIONS_FILE
from ..timing import TimingTracker

MAGIC = b"PSK1"
RECORD = struct.Struct("<BId")  # kind, payload length, phone clock in ms
FRAME, CONTROL = 1, 2
MAX_CHUNK_BYTES = 16_000_000  # a second of frames is about 0.2 MB
MAX_INTAKES = 4  # sessions being handed over at once
SESSION_ID = re.compile(r"^[A-Za-z0-9-]{8,64}$")
INCOMING = ".incoming"  # inside recordings/: half-received sessions


class KeptError(ValueError):
    """A chunk that cannot be read."""


def log(message: str) -> None:
    print(f"[kept] {message}", flush=True)


def pack_chunk(records: list[tuple[int, float, bytes]]) -> bytes:
    """(kind, phone clock ms, payload) records as one chunk. The phone's keep.js does the same."""
    parts = [MAGIC]
    for kind, t_ms, payload in records:
        parts.append(RECORD.pack(kind, len(payload), t_ms))
        parts.append(payload)
    return b"".join(parts)


def unpack_chunk(data: bytes) -> list[tuple[int, float, bytes]]:
    if data[:4] != MAGIC:
        raise KeptError("not a kept chunk (wrong first bytes)")
    records, at = [], 4
    while at < len(data):
        if at + RECORD.size > len(data):
            raise KeptError("chunk cut off inside a record's header")
        kind, length, t_ms = RECORD.unpack_from(data, at)
        at += RECORD.size
        if kind not in (FRAME, CONTROL) or at + length > len(data):
            raise KeptError("chunk cut off inside a record, or an unknown kind of record")
        records.append((kind, t_ms, data[at : at + length]))
        at += length
    return records


@dataclass
class Intake:
    """One session on its way in."""

    session: str
    writer: RecordingWriter
    tracker: TimingTracker = field(default_factory=TimingTracker)
    next_chunk: int = 0
    frames: int = 0  # frame records received (readable or not)
    bad_frames: int = 0
    first_ms: float | None = None
    last_ms: float | None = None

    def take(self, records: list[tuple[int, float, bytes]]) -> None:
        for kind, t_ms, payload in records:
            t_ns = int(t_ms * 1e6)
            self.first_ms = t_ms if self.first_ms is None else self.first_ms
            self.last_ms = t_ms
            if kind == FRAME:
                self.frames += 1
                try:
                    frame = protocol.decode_frame(payload, t_ns)
                except protocol.ProtocolError:
                    self.bad_frames += 1  # left out, as the live path leaves out a frame it cannot read
                    continue
                self.writer.write_frame(payload, t_ns)
                self.tracker.add(frame)
            else:
                try:
                    message = json.loads(payload.decode("utf-8"))
                except ValueError:
                    continue
                if not isinstance(message, dict):
                    continue
                self.writer.write_event(message, t_ns)
                if message.get("type") == "hello" and not self.writer.meta.get("hello"):
                    self.writer.update_meta(hello=message)
                elif message.get("type") == "camera_report":
                    self.writer.update_meta(camera_report=message)
        self.next_chunk += 1


_INTAKES: dict[str, Intake] = {}


def reset() -> None:
    """Forget every half-received session (tests; the files in .incoming stay until the next hand-over)."""
    for intake in _INTAKES.values():
        intake.writer.close()
    _INTAKES.clear()


def _incoming(session: str) -> Path:
    return config.RECORDINGS_DIR / INCOMING / session


def _already_here(session: str) -> dict | None:
    """The recording made from this kept session at an earlier hand-over, if there is one."""
    root = config.RECORDINGS_DIR
    if not root.is_dir():
        return None
    for folder in sorted(root.iterdir(), reverse=True):
        meta_file = folder / "meta.json"
        if not meta_file.is_file():
            continue
        try:
            meta = json.loads(meta_file.read_text(encoding="utf-8"))
        except ValueError:
            continue
        kept = meta.get("kept_on_phone")
        if kept and meta.get("session_id") == session:
            return {"recording": folder.name, "frames": kept.get("frames")}
    return None


def _iso(t_ms: float) -> str:
    return dt.datetime.fromtimestamp(t_ms / 1000).isoformat(timespec="seconds")


def _begin(session: str) -> Intake:
    old = _INTAKES.pop(session, None)
    if old is not None:
        old.writer.close()
    folder = _incoming(session)
    if folder.exists():  # a hand-over that was broken off: ours alone, begun again from the start
        shutil.rmtree(folder)
    meta = {
        "note": "Per-frame numbers only (patch and region colours, landmarks, timestamps). No video. "
        "Kept on the phone while it had no PC, and handed over afterwards.",
        "protocol": protocol.VERSION,
        "pulsescape": __version__,
        "session_id": session,
        "created": None,
        "hello": None,
        "patches": json.loads(PATCHES_FILE.read_text(encoding="utf-8")),
        "regions": json.loads(REGIONS_FILE.read_text(encoding="utf-8")),
        "camera_report": None,
        "segments": [],
        "timing": None,
        "kept_on_phone": None,
    }
    intake = Intake(session, RecordingWriter(folder, meta))
    _INTAKES[session] = intake
    return intake


def take_chunk(session: str, number: int, data: bytes) -> tuple[int, dict]:
    """One chunk from the phone. Returns (HTTP status, answer)."""
    if not SESSION_ID.match(session):
        return 400, {"error": "not a session id"}
    if len(data) > MAX_CHUNK_BYTES:
        return 413, {"error": "chunk too large"}
    intake = _INTAKES.get(session)
    expected = intake.next_chunk if intake else 0
    if number < expected:
        # Here already (sent twice, or the phone began again from its first chunk): carry on
        # from where this side is. Chunks never change once the phone has written them.
        return 200, {"next": expected, "frames": intake.frames}
    if number > expected:
        return 409, {"expected": expected}  # e.g. this server was restarted: the phone begins again
    if number == 0:
        done = _already_here(session)
        if done:
            return 200, {"already": done["recording"], "frames": done["frames"]}
        if len(_INTAKES) >= MAX_INTAKES:
            return 503, {"error": "too many sessions being handed over at once"}
    try:
        records = unpack_chunk(data)
    except KeptError as err:
        return 400, {"error": str(err)}
    if number == 0:
        intake = _begin(session)
        log(f"taking in a session kept on the phone ({session[:8]})")
    intake.take(records)
    if intake.writer.stopped_reason:
        return 507, {"error": intake.writer.stopped_reason}
    return 200, {"next": intake.next_chunk, "frames": intake.frames}


def finish(session: str, said: dict, who: str = "?") -> tuple[int, dict]:
    """The phone says it has sent everything: check the counts, then make it a recording."""
    if not SESSION_ID.match(session):
        return 400, {"error": "not a session id"}
    intake = _INTAKES.get(session)
    if intake is None:
        done = _already_here(session)
        if done:
            return 200, {"recording": done["recording"], "frames": done["frames"], "already": done["recording"]}
        return 409, {"expected": 0}
    if said.get("chunks") != intake.next_chunk or said.get("frames") != intake.frames:
        return 409, {"expected": intake.next_chunk, "frames": intake.frames,
                     "error": "the counts differ from what arrived: nothing was made of it"}
    w = intake.writer
    first, last = intake.first_ms or 0.0, intake.last_ms or 0.0
    w.update_meta(
        created=_iso(first),
        segments=[{"connected": _iso(first), "client": f"kept on the phone, handed over from {who}", "disconnected": _iso(last)}],
        timing=intake.tracker.report(),
        kept_on_phone={
            "handed_over": dt.datetime.now().isoformat(timespec="seconds"),
            "chunks": intake.next_chunk,
            "frames": intake.frames,
            "unreadable_frames": intake.bad_frames,
        },
    )
    w.close()
    # Named after the time it was MADE (the phone's clock), so it sorts among the others.
    final = new_recording_dir(when=dt.datetime.fromtimestamp(first / 1000))
    os.replace(w.dir, final)
    del _INTAKES[session]
    log(f"recording {final.name}: {w.frames_written} frames kept on the phone, handed over from {who}")
    return 200, {"recording": final.name, "frames": intake.frames}


router = APIRouter()


@router.get("/api/kept")
def kept_wanted() -> dict:
    """The phone page asks this when it has kept sessions: an answer means the PC is in reach, so it sends them."""
    return {"takes": True, "being_taken": len(_INTAKES)}


@router.post("/api/kept/{session}/finish")
async def kept_finish(session: str, request: Request) -> JSONResponse:
    try:
        said = json.loads(await request.body() or b"{}")
    except ValueError:
        said = {}
    status, answer = finish(session, said if isinstance(said, dict) else {}, request.client.host if request.client else "?")
    return JSONResponse(answer, status_code=status)


@router.post("/api/kept/{session}/{number}")
async def kept_chunk(session: str, number: int, request: Request) -> JSONResponse:
    declared = int(request.headers.get("content-length") or 0)
    if declared > MAX_CHUNK_BYTES:
        return JSONResponse({"error": "chunk too large"}, status_code=413)
    status, answer = take_chunk(session, number, await request.body())
    return JSONResponse(answer, status_code=status)
