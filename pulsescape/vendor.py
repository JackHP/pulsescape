"""Download the browser libraries the pages need: pinned and hash-checked.

Nothing is loaded from a CDN at runtime. The phone and the viewer fetch these
files from the PC, so the pages work the same every time and can't change
underneath us.

  - MediaPipe Tasks (face tracking on the phone) + its face model
  - three.js (the 3D face in the PC viewer's pulse map)

Run once, and again after changing a version below:
    .venv\\Scripts\\python.exe -m pulsescape vendor
"""

from __future__ import annotations

import base64
import hashlib
import io
import json
import tarfile
import urllib.request

from . import config

VENDOR_DIR = config.WEB_DIR / "vendor"
MEDIAPIPE_DIR = VENDOR_DIR / "mediapipe"
VERSIONS_FILE = MEDIAPIPE_DIR / "versions.json"

# MediaPipe Tasks for the web (face tracking), from npm. The integrity value is
# npm's own published hash of the package file, so a corrupted or tampered
# download is rejected. Pinned to a release that had been out for 3 weeks.
TASKS_VISION_VERSION = "1.2.2"
TASKS_VISION_URL = (
    "https://registry.npmjs.org/@mediapipe/tasks-vision/-/"
    f"tasks-vision-{TASKS_VISION_VERSION}.tgz"
)
TASKS_VISION_INTEGRITY = (
    "sha512-Z7BikxnTvlKgc3d/Nw+LV6B0xyAACxYeAHHUu/xUhm1SV7jlExa9M37beiF/wZFoy0H+cs1PlIT2Z4km02UEHQ=="
)
# File in the package -> where it goes under web/vendor/mediapipe/.
# (Destinations come from this table, never from the archive, so a malicious
# archive can't write anywhere else.)
TASKS_VISION_FILES = {
    "package/vision_bundle.mjs": "vision_bundle.mjs",
    "package/wasm/vision_wasm_internal.js": "wasm/vision_wasm_internal.js",
    "package/wasm/vision_wasm_internal.wasm": "wasm/vision_wasm_internal.wasm",
}

# The face model (478 landmarks). Same bytes as Google's "latest" since 2023.
FACE_MODEL_URL = (
    "https://storage.googleapis.com/mediapipe-models/face_landmarker/"
    "face_landmarker/float16/1/face_landmarker.task"
)
FACE_MODEL_SHA256 = "64184e229b263107bc2b804c6625db1341ff2bb731874b0bcc2fe6544e0bc9ff"

MEDIAPIPE_PINS = {
    "tasks-vision": TASKS_VISION_VERSION,
    "tasks-vision-integrity": TASKS_VISION_INTEGRITY,
    "face-model-sha256": FACE_MODEL_SHA256,
}

# three.js (3D drawing in the browser), from npm, checked the same way.
# 0.187.0 was published 2026-10-30, the newest release at least two weeks
# old when it was pinned. The viewer loads it through an import
# map in web/viewer/index.html ("three" -> /vendor/three/three.module.js).
THREE_VERSION = "0.187.0"
THREE_URL = f"https://registry.npmjs.org/three/-/three-{THREE_VERSION}.tgz"
THREE_INTEGRITY = (
    "sha512-Qiu7R+Cmh8CstZsY1uJOSWnVlfo7ZtNLV7mF8Jltk3LB3AtDu9cRZlcnRKkAk8Y4z6KKw35z7Y7Urd7jWY8etA=="
)
THREE_DIR = VENDOR_DIR / "three"
THREE_VERSIONS_FILE = THREE_DIR / "versions.json"
# three.module.js imports everything else from ./three.core.js (no other imports).
# The two "addons" read .glb files (a 3D scan of a face, web/viewer/scanface.js):
# GLTFLoader imports "three", ../utils/BufferGeometryUtils.js and ../utils/SkeletonUtils.js (and
# those only "three"), so the three keep their folders.
THREE_FILES = {
    "package/build/three.module.js": "three.module.js",
    "package/build/three.core.js": "three.core.js",
    "package/examples/jsm/loaders/GLTFLoader.js": "addons/loaders/GLTFLoader.js",
    "package/examples/jsm/utils/BufferGeometryUtils.js": "addons/utils/BufferGeometryUtils.js",
    "package/examples/jsm/utils/SkeletonUtils.js": "addons/utils/SkeletonUtils.js",
    "package/LICENSE": "LICENSE",
}
THREE_PINS = {
    "three": THREE_VERSION,
    "three-integrity": THREE_INTEGRITY,
}

# The pages' own typeface: Archivo (SIL Open Font Licence), one file that holds every weight
# and width ("variable"), from the npm package Fontsource makes of it, checked the same way.
# 5.3.0 was published 2026-07-19. Used by web/ui/tokens.css; without it the pages fall back
# to fonts the device has and still work, so a missing font is reported but stops nothing.
ARCHIVO_VERSION = "5.3.0"
ARCHIVO_URL = f"https://registry.npmjs.org/@fontsource-variable/archivo/-/archivo-{ARCHIVO_VERSION}.tgz"
ARCHIVO_INTEGRITY = (
    "sha512-HogK8FJelrD1o7TlZlkIVtHgc20bO5PZRWE7mUeUTdMN055alznQV6/00J00IBeu8FQAH4s3zW9UJNvKExXf+g=="
)
FONTS_DIR = VENDOR_DIR / "fonts"
FONTS_VERSIONS_FILE = FONTS_DIR / "versions.json"
ARCHIVO_FILES = {
    "package/files/archivo-latin-wdth-normal.woff2": "archivo.woff2",  # weight 100-900, width 62-125
    "package/LICENSE": "archivo-LICENSE.txt",
}
FONTS_PINS = {
    "archivo": ARCHIVO_VERSION,
    "archivo-integrity": ARCHIVO_INTEGRITY,
}

PINS = {**MEDIAPIPE_PINS, **THREE_PINS, **FONTS_PINS}


class IntegrityError(RuntimeError):
    pass


def npm_integrity(data: bytes) -> str:
    """npm's 'integrity' format: 'sha512-' + base64 of the SHA-512 digest."""
    return "sha512-" + base64.b64encode(hashlib.sha512(data).digest()).decode()


def _download(url: str) -> bytes:
    print(f"  downloading {url}")
    with urllib.request.urlopen(url, timeout=120) as r:
        return r.read()


def _installed(versions_file) -> dict | None:
    try:
        return json.loads(versions_file.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None


def _mediapipe_ok() -> bool:
    files_ok = all((MEDIAPIPE_DIR / dest).is_file() for dest in TASKS_VISION_FILES.values()) and (
        MEDIAPIPE_DIR / "face_landmarker.task"
    ).is_file()
    return _installed(VERSIONS_FILE) == MEDIAPIPE_PINS and files_ok


def _three_ok() -> bool:
    files_ok = all((THREE_DIR / dest).is_file() for dest in THREE_FILES.values())
    return _installed(THREE_VERSIONS_FILE) == THREE_PINS and files_ok


def _fonts_ok() -> bool:
    files_ok = all((FONTS_DIR / dest).is_file() for dest in ARCHIVO_FILES.values())
    return _installed(FONTS_VERSIONS_FILE) == FONTS_PINS and files_ok


def vendor_problem() -> str | None:
    """Why the phone page or the viewer can't load their libraries, or None if all are in place."""
    missing = []
    if not _mediapipe_ok():
        missing.append("face-tracking files for the phone page (MediaPipe)")
    if not _three_ok():
        missing.append(f"three.js {THREE_VERSION} for the viewer's 3D pulse map")
    if not _fonts_ok():
        missing.append("the pages' typeface (Archivo; they fall back to the device's own fonts)")
    if not missing:
        return None
    return (
        "Missing or out of date: " + "; ".join(missing) + ".\n"
        r"Run:  .venv\Scripts\python.exe -m pulsescape vendor"
    )


def _fetch_mediapipe() -> None:
    tgz = _download(TASKS_VISION_URL)
    got = npm_integrity(tgz)
    if got != TASKS_VISION_INTEGRITY:
        raise IntegrityError(f"tasks-vision hash mismatch:\n  expected {TASKS_VISION_INTEGRITY}\n  got      {got}")

    model = _download(FACE_MODEL_URL)
    got = hashlib.sha256(model).hexdigest()
    if got != FACE_MODEL_SHA256:
        raise IntegrityError(f"face model hash mismatch:\n  expected {FACE_MODEL_SHA256}\n  got      {got}")

    (MEDIAPIPE_DIR / "wasm").mkdir(parents=True, exist_ok=True)
    with tarfile.open(fileobj=io.BytesIO(tgz), mode="r:gz") as tar:
        for member_name, dest in TASKS_VISION_FILES.items():
            member = tar.getmember(member_name)
            if not member.isfile():
                raise IntegrityError(f"{member_name} is not a regular file in the package")
            (MEDIAPIPE_DIR / dest).write_bytes(tar.extractfile(member).read())
    (MEDIAPIPE_DIR / "face_landmarker.task").write_bytes(model)
    VERSIONS_FILE.write_text(json.dumps(MEDIAPIPE_PINS, indent=2), encoding="utf-8")
    print(f"Vendor files ready in {MEDIAPIPE_DIR} (MediaPipe tasks-vision {TASKS_VISION_VERSION})")


def _fetch_three() -> None:
    tgz = _download(THREE_URL)
    got = npm_integrity(tgz)
    if got != THREE_INTEGRITY:
        raise IntegrityError(f"three hash mismatch:\n  expected {THREE_INTEGRITY}\n  got      {got}")
    THREE_DIR.mkdir(parents=True, exist_ok=True)
    with tarfile.open(fileobj=io.BytesIO(tgz), mode="r:gz") as tar:
        for member_name, dest in THREE_FILES.items():
            member = tar.getmember(member_name)
            if not member.isfile():
                raise IntegrityError(f"{member_name} is not a regular file in the package")
            (THREE_DIR / dest).parent.mkdir(parents=True, exist_ok=True)
            (THREE_DIR / dest).write_bytes(tar.extractfile(member).read())
    THREE_VERSIONS_FILE.write_text(json.dumps(THREE_PINS, indent=2), encoding="utf-8")
    print(f"Vendor files ready in {THREE_DIR} (three.js {THREE_VERSION})")


def _fetch_fonts() -> None:
    tgz = _download(ARCHIVO_URL)
    got = npm_integrity(tgz)
    if got != ARCHIVO_INTEGRITY:
        raise IntegrityError(f"Archivo hash mismatch:\n  expected {ARCHIVO_INTEGRITY}\n  got      {got}")
    FONTS_DIR.mkdir(parents=True, exist_ok=True)
    with tarfile.open(fileobj=io.BytesIO(tgz), mode="r:gz") as tar:
        for member_name, dest in ARCHIVO_FILES.items():
            member = tar.getmember(member_name)
            if not member.isfile():
                raise IntegrityError(f"{member_name} is not a regular file in the package")
            (FONTS_DIR / dest).write_bytes(tar.extractfile(member).read())
    FONTS_VERSIONS_FILE.write_text(json.dumps(FONTS_PINS, indent=2), encoding="utf-8")
    print(f"Vendor files ready in {FONTS_DIR} (Archivo {ARCHIVO_VERSION})")


def fetch_all(force: bool = False) -> None:
    """Download whatever is missing or out of date (everything with force=True)."""
    if not force and vendor_problem() is None:
        print(f"Vendor files already up to date in {VENDOR_DIR}")
        return
    if force or not _mediapipe_ok():
        _fetch_mediapipe()
    if force or not _three_ok():
        _fetch_three()
    if force or not _fonts_ok():
        _fetch_fonts()
