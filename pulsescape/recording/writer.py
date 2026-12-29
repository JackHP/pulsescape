"""Record a session to disk: per-frame numbers only, never video.

    recordings/<YYYY-MM-DD_HH-MM-SS>/
      meta.json     what the session was: phone, camera report, the patch
                    definitions in use, connection segments, timing report
      frames.bin    every frame message exactly as received (layout below)
      events.jsonl  every control message (hello, camera report, clock
                    samples, ...), one JSON object per line

frames.bin is a sequence of records:
    u32  payload length in bytes        (little-endian)
    u64  server receive time, ns since 1970 (little-endian)
    ...  payload: the binary frame message (pulsescape/protocol.py)

Storing the exact bytes means replay decodes them with the same code as
live, so the two can't drift apart. The file is only ever appended to and is
flushed about once a second; after a crash, at most the last second and a
cut-off final record are lost, and the reader detects the cut.
"""

from __future__ import annotations

import datetime as dt
import json
import os
import shutil
import struct
import time
from pathlib import Path

from .. import config

FORMAT_VERSION = 1
RECORD_HEADER = struct.Struct("<IQ")
FLUSH_INTERVAL_S = 1.0
MIN_FREE_BYTES = 1024**3  # stop recording (not the session) below 1 GB free
DISK_CHECK_EVERY = 300  # frames (~10 s)
EVENT_DISK_CHECK_BYTES = 1_000_000  # control messages: check free space after every ~1 MB


def new_recording_dir(root: Path | None = None, when: dt.datetime | None = None) -> Path:
    """A folder name not yet in use, from the time `when` (default: now)."""
    root = root or config.RECORDINGS_DIR
    root.mkdir(parents=True, exist_ok=True)
    base = (when or dt.datetime.now()).strftime("%Y-%m-%d_%H-%M-%S")
    path, n = root / base, 2
    while path.exists():
        path, n = root / f"{base}_{n}", n + 1
    return path


class RecordingWriter:
    def __init__(self, directory: Path, meta: dict):
        self.dir = directory
        self.dir.mkdir(parents=True, exist_ok=True)
        self.meta = {"format": FORMAT_VERSION, **meta}
        self.frames_written = 0
        self._event_bytes = 0
        self.stopped_reason: str | None = None
        self._frames = None
        self._events = None
        self.open()
        self.write_meta()

    @property
    def name(self) -> str:
        return self.dir.name

    @property
    def is_open(self) -> bool:
        return self._frames is not None

    def open(self) -> None:
        """Open (or re-open, after a reconnect) the data files for appending."""
        self._frames = open(self.dir / "frames.bin", "ab")
        self._events = open(self.dir / "events.jsonl", "a", encoding="utf-8")
        self._last_flush = time.monotonic()

    def write_frame(self, payload: bytes, t_received_ns: int) -> None:
        if self.stopped_reason or self._frames is None:
            return
        self._frames.write(RECORD_HEADER.pack(len(payload), t_received_ns))
        self._frames.write(payload)
        self.frames_written += 1
        if self.frames_written % DISK_CHECK_EVERY == 0:
            self._check_disk()
        self._maybe_flush()

    def write_event(self, message: dict, t_received_ns: int) -> None:
        if self.stopped_reason or self._events is None:
            return
        line = json.dumps({"t_received_ns": t_received_ns, "message": message}) + "\n"
        self._events.write(line)
        self._event_bytes += len(line)
        if self._event_bytes >= EVENT_DISK_CHECK_BYTES:  # events have their own disk check
            self._event_bytes = 0
            self._check_disk()
        self._maybe_flush()

    def _check_disk(self) -> None:
        free = shutil.disk_usage(self.dir).free
        if free < MIN_FREE_BYTES:
            self.stopped_reason = f"disk nearly full ({free / 1e9:.2f} GB free): recording stopped"

    def update_meta(self, **fields) -> None:
        self.meta.update(fields)
        self.write_meta()

    def write_meta(self) -> None:
        # Write to a temporary file, then swap it in: meta.json is never half-written.
        tmp = self.dir / "meta.json.tmp"
        tmp.write_text(json.dumps(self.meta, indent=2), encoding="utf-8")
        os.replace(tmp, self.dir / "meta.json")

    def size_bytes(self) -> int:
        return sum(f.stat().st_size for f in self.dir.iterdir() if f.is_file())

    def _maybe_flush(self) -> None:
        now = time.monotonic()
        if now - self._last_flush >= FLUSH_INTERVAL_S:
            self.flush()
            self._last_flush = now

    def flush(self) -> None:
        for f in (self._frames, self._events):
            if f is not None:
                f.flush()

    def close(self) -> None:
        self.flush()
        for f in (self._frames, self._events):
            if f is not None:
                f.close()
        self._frames = self._events = None
