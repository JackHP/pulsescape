"""3D scans of your face, for the viewer's "my scan" shape.

The pulse map can be painted on a scan of your own face instead of
the smooth generic mask. A scan is a `.glb` file
made by a scanning app on the phone: a shape with a photo wrapped around it.
It is a picture of a face, so it is treated like the recordings:

- it comes straight from the phone (or the viewer page) to this server over
  the home Wi-Fi, and goes nowhere else;
- it is kept in `scans/`, which is gitignored: never committed, never pushed.

    GET  /api/scans                    the scans here, newest first
    POST /api/scans                    the body is the .glb file's bytes
    GET  /api/scans/<name>/scan.glb    the file again, for the viewer
    GET  /api/scans/<name>/fit         where the face is on the scan (404: not matched yet)
    PUT  /api/scans/<name>/fit         save that (the viewer works it out, web/viewer/scanfit.js)

What is checked on the way in:
- Only GLB (binary glTF, version 2): the file must begin with the four
  letters "glTF", say version 2, and say its own length, which must be the
  number of bytes that arrived. Anything else is refused and not kept.
- A size limit, enforced while the bytes arrive (not after).
- The name on disk is chosen here (the time of arrival), never taken from
  the sender, so nothing sent can decide where a file is written.
- A file is built in scans/.incoming/ and moved to its place only when it is
  whole, so a broken upload never looks like a scan.

A "fit" is small: the turn, scale and shift that bring the scan face-on in
centimetres, and where the face mesh's 468 points lie on it. From those the
viewer cuts the scan to the mask's outline and knows which part of the scan
belongs to which skin region. See web/viewer/scanface.js.
"""

from __future__ import annotations

import datetime as dt
import json
import math
import os
import re
import shutil
import struct
import uuid
from pathlib import Path

from fastapi import APIRouter, Request
from fastapi.responses import FileResponse, JSONResponse

from . import config

MAX_SCAN_BYTES = 400_000_000  # a head scan is tens of MB; this is a guard, not a target
MAX_FIT_BYTES = 200_000
MAX_SCANS = 50
LANDMARKS = 468
FIT_METHODS = ("found", "view", "clicked")
NAME_RULE = re.compile(r"\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}(-\d{1,2})?")
SCAN_FILE = "scan.glb"
FIT_FILE = "fit.json"


def log(message: str) -> None:
    print(f"[scans] {message}", flush=True)


def glb_problem(head: bytes, total: int) -> str | None:
    """Why these bytes are not a GLB file of `total` bytes, or None if the header is right.

    A GLB file starts with 12 bytes: the letters "glTF", the version (2) and
    the length of the whole file, the last two as 32-bit numbers.
    """
    if len(head) < 12 or head[:4] != b"glTF":
        return "not a GLB file (it does not begin with 'glTF'); export the scan as GLB"
    version, length = struct.unpack("<II", head[4:12])
    if version != 2:
        return f"GLB version {version}; only version 2 is read"
    if length != total:
        return f"the file says it is {length} bytes long but {total} arrived (cut off on the way?)"
    return None


def scan_dir(name: str) -> Path | None:
    """The folder of a scan, or None if the name isn't one of ours (names become paths)."""
    if not NAME_RULE.fullmatch(name):
        return None
    folder = config.SCANS_DIR / name
    return folder if (folder / SCAN_FILE).is_file() else None


def list_scans() -> list[dict]:
    """Scans on this PC, newest first."""
    root = config.SCANS_DIR
    if not root.is_dir():
        return []
    out = []
    for folder in sorted(root.iterdir(), reverse=True):
        if not NAME_RULE.fullmatch(folder.name) or not (folder / SCAN_FILE).is_file():
            continue
        out.append({
            "name": folder.name,
            "size_mb": round((folder / SCAN_FILE).stat().st_size / 1e6, 1),
            "matched": (folder / FIT_FILE).is_file(),
        })
    return out


def _new_name() -> str:
    stamp = dt.datetime.now().strftime("%Y-%m-%d_%H-%M-%S")
    name, n = stamp, 1
    while (config.SCANS_DIR / name).exists():
        n += 1
        name = f"{stamp}-{n}"
    return name


def fit_problem(fit) -> str | None:
    """Why this is not a usable fit, or None. (The viewer made it; still, it becomes a file.)"""

    def numbers(xs, n) -> bool:
        return (isinstance(xs, list) and len(xs) == n
                and all(isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v) for v in xs))

    if not isinstance(fit, dict) or fit.get("version") != 1:
        return "not a version 1 fit"
    if fit.get("method") not in FIT_METHODS:
        return f"method must be one of {', '.join(FIT_METHODS)}"
    if not numbers(fit.get("rotation"), 9) or not numbers(fit.get("centre"), 3):
        return "rotation needs 9 numbers and centre 3"
    scale = fit.get("scale")
    if not numbers([scale], 1) or not scale > 0:
        return "scale must be a positive number"
    marks = fit.get("landmarks")
    if not isinstance(marks, list) or len(marks) != LANDMARKS or not all(numbers(p, 3) for p in marks):
        return f"landmarks must be {LANDMARKS} points of 3 numbers"
    return None


router = APIRouter()


@router.get("/api/scans")
def scans() -> list[dict]:
    return list_scans()


@router.post("/api/scans")
async def scan_upload(request: Request) -> JSONResponse:
    declared = int(request.headers.get("content-length") or 0)
    if declared > MAX_SCAN_BYTES:
        return JSONResponse({"error": f"too large: the limit is {MAX_SCAN_BYTES // 1_000_000} MB"}, status_code=413)
    if len(list_scans()) >= MAX_SCANS:
        return JSONResponse({"error": f"{MAX_SCANS} scans are kept already; delete a folder in scans/ first"}, status_code=409)
    incoming = config.SCANS_DIR / ".incoming"
    incoming.mkdir(parents=True, exist_ok=True)
    part = incoming / f"{uuid.uuid4().hex}.part"
    total = 0
    head = b""
    try:
        with part.open("wb") as f:
            async for chunk in request.stream():
                total += len(chunk)
                if total > MAX_SCAN_BYTES:
                    raise ValueError(f"too large: the limit is {MAX_SCAN_BYTES // 1_000_000} MB")
                if len(head) < 12:
                    head += chunk[: 12 - len(head)]
                f.write(chunk)
        problem = glb_problem(head, total)
        if problem:
            raise ValueError(problem)
        name = _new_name()
        (config.SCANS_DIR / name).mkdir()
        os.replace(part, config.SCANS_DIR / name / SCAN_FILE)
    except ValueError as err:
        part.unlink(missing_ok=True)
        status = 413 if "too large" in str(err) else 400
        log(f"refused an upload from {request.client.host if request.client else '?'}: {err}")
        return JSONResponse({"error": str(err)}, status_code=status)
    except BaseException:
        part.unlink(missing_ok=True)  # the phone went away mid-upload: nothing is kept
        raise
    log(f"scan {name} arrived: {total / 1e6:.1f} MB")
    return JSONResponse({"name": name, "size_mb": round(total / 1e6, 1)})


@router.get("/api/scans/{name}/scan.glb")
def scan_file(name: str):
    folder = scan_dir(name)
    if folder is None:
        return JSONResponse({"error": "no such scan"}, status_code=404)
    return FileResponse(folder / SCAN_FILE, media_type="model/gltf-binary")


@router.get("/api/scans/{name}/fit")
def scan_fit(name: str):
    folder = scan_dir(name)
    if folder is None:
        return JSONResponse({"error": "no such scan"}, status_code=404)
    try:
        return JSONResponse(json.loads((folder / FIT_FILE).read_text(encoding="utf-8")))
    except (OSError, ValueError):
        return JSONResponse({"error": "not matched to the face yet"}, status_code=404)


@router.put("/api/scans/{name}/fit")
async def scan_fit_save(name: str, request: Request) -> JSONResponse:
    folder = scan_dir(name)
    if folder is None:
        return JSONResponse({"error": "no such scan"}, status_code=404)
    body = await request.body()
    if len(body) > MAX_FIT_BYTES:
        return JSONResponse({"error": "too large for a fit"}, status_code=413)
    try:
        fit = json.loads(body)
    except ValueError:
        return JSONResponse({"error": "not JSON"}, status_code=400)
    problem = fit_problem(fit)
    if problem:
        return JSONResponse({"error": problem}, status_code=400)
    # Only the fields we know, so nothing else rides along into the file.
    kept = {k: fit[k] for k in ("version", "method", "rotation", "scale", "centre", "landmarks")}
    kept["residual_cm"] = fit.get("residual_cm") if isinstance(fit.get("residual_cm"), (int, float)) else None
    kept["saved_at"] = dt.datetime.now().isoformat(timespec="seconds")
    tmp = folder / (FIT_FILE + ".tmp")
    tmp.write_text(json.dumps(kept), encoding="utf-8")
    os.replace(tmp, folder / FIT_FILE)
    log(f"scan {name}: the match to the face was saved ({fit['method']})")
    return JSONResponse({"saved": name})


def print_scans() -> None:
    """`python -m pulsescape scans`"""
    items = list_scans()
    if not items:
        print(f"No scans in {config.SCANS_DIR}")
        print("Send one from the phone: open  /scan/  on the server's address and choose the .glb file.")
        return
    print(f"{'scan':<24}{'size':>10}  matched to the face")
    for s in items:
        print(f"{s['name']:<24}{s['size_mb']:>8.1f}MB  {'yes' if s['matched'] else 'not yet (do it in the viewer)'}")
    print(f"(kept in {config.SCANS_DIR}, never committed; delete a scan by deleting its folder)")


def cleanup_incoming() -> None:
    """Remove what broken uploads left behind (called when the server starts)."""
    shutil.rmtree(config.SCANS_DIR / ".incoming", ignore_errors=True)
