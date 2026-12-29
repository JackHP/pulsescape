"""Save a pulse map as a baseline, and compare later maps with it.

A baseline is one session's map (the compute_map result), saved as JSON
under config.BASELINES_DIR (`baselines/`, gitignored: it's physiological
data). Later, compare() says for each region how much stronger or weaker
its pulse is now: change = strength now / strength then - 1 (-0.3 = 30%
weaker).

Two maps of the same face never agree exactly: each strength has noise,
and its map says how much (strength_err). A change only counts as
"significant" when it is more than 3 combined standard uncertainties:

    z = (now - then) / sqrt(err_now^2 + err_then^2),   significant if |z| > 3

Why 3: about 80 regions are compared at once; at 2, chance alone would
flag about 4 of them every time. At 3, two maps of the same synthetic face
(800 px per region, 30 s each) showed one chance flag in about every
second comparison, never more; a 30% weaker forehead was flagged in about
80% of its regions. Only regions confident in BOTH maps are compared, with
one exception: a region that the map now marks "weak" (measured well,
pulsing less than the rest of the face; signal/maps.py) is compared too.
Its strength and uncertainty are as good as any other region's; it is not
trusted only because there is little pulse left to follow, which is exactly
the change a comparison should show (skin after an ice pack). The baseline's
side must be confident: a ratio needs a real pulse to divide by.

Things this noise model can't see, so read changes with care: different
light (brighter, from another side), a different distance or angle to the
camera, make-up, temperature, time of day. A change here is a difference
between two estimated maps from an experimental setup, never a diagnosis.

Names are typed in the viewer and become file names, so only plain names
are allowed (letters, digits, space, - _ .), never paths.
"""

from __future__ import annotations

import json
import math
import os
import re
from datetime import datetime
from pathlib import Path

import numpy as np

from . import config

FORMAT = 1
CHANGE_Z = 3.0
MIN_CONFIDENCE = 0.5
MAP_KEYS = ("status", "seconds", "needed", "window_s", "bpm", "reference_snr_db", "beat_samples", "regions",
            "symmetry")  # what a baseline keeps of a map (not the live message's landmarks etc.)
_NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9 _.-]{0,59}")
_RESERVED = {"con", "prn", "aux", "nul", *(f"com{i}" for i in range(10)), *(f"lpt{i}" for i in range(10))}


def _path(name: str) -> Path:
    """The baseline's file, refusing anything that isn't a plain name (no paths, no tricks)."""
    if not isinstance(name, str) or not _NAME.fullmatch(name) or name != name.strip() or name.endswith("."):
        raise ValueError("baseline name: 1-60 letters, digits, spaces, - _ . (starting with a letter or digit)")
    if name.split(".")[0].strip().lower() in _RESERVED:
        raise ValueError(f"baseline name {name!r} is reserved on Windows")
    return config.BASELINES_DIR / f"{name}.json"


def save_baseline(map_result: dict, name: str, meta: dict | None = None) -> Path:
    """Save a map (status "ok", with a heartbeat) under `name`. Replaces an older one of the same name."""
    if map_result.get("status") != "ok" or map_result.get("bpm") is None:
        raise ValueError("this map has no heartbeat yet: nothing to save as a baseline")
    path = _path(name)
    # Windows file names ignore upper/lower case: "rest" would silently replace "Rest".
    root = config.BASELINES_DIR
    if root.is_dir():
        for other in root.glob("*.json"):
            if other.stem.lower() == name.lower() and other.stem != name:
                raise ValueError(f"a baseline called {other.stem!r} already exists (names ignore upper/lower case)")
    data = {
        "format": FORMAT,
        "name": name,
        "saved_at": datetime.now().astimezone().isoformat(timespec="seconds"),
        "meta": dict(meta or {}),
        "map": {k: map_result[k] for k in MAP_KEYS if k in map_result},
    }
    text = json.dumps(data, allow_nan=False, indent=1)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(text, encoding="utf-8")
    os.replace(tmp, path)  # all or nothing: a crash mid-write never leaves half a baseline
    return path


def load_baseline(name: str) -> dict:
    """The saved baseline: {"format", "name", "saved_at", "meta", "map"}.

    FileNotFoundError if none; ValueError if the file isn't a baseline this code can use
    (hand-edited, from another program): it is refused here, not halfway through a comparison.
    """
    data = json.loads(_path(name).read_text(encoding="utf-8"))
    if not _well_formed(data):
        raise ValueError(f"{name}.json is not a usable baseline")
    return data


def _well_formed(data) -> bool:
    """The shape list_baselines and compare rely on."""
    if not (isinstance(data, dict) and isinstance(data.get("name"), str) and isinstance(data.get("saved_at"), str)
            and isinstance(data.get("map"), dict) and isinstance(data.get("meta", {}), dict)):
        return False
    regions = data["map"].get("regions")
    return isinstance(regions, list) and all(isinstance(r, dict) and isinstance(r.get("id"), str) for r in regions)


def list_baselines() -> list[dict]:
    """Saved baselines, newest first: [{"name", "saved_at", "bpm", "confident_regions", "meta"}]."""
    items = []
    root = config.BASELINES_DIR
    if not root.is_dir():
        return items
    for path in root.glob("*.json"):
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
            if not _well_formed(data):
                continue  # not a baseline we can use: leave it out rather than fail the list
            regions = data["map"]["regions"]
            items.append({
                "name": data["name"],
                "saved_at": data["saved_at"],
                "bpm": data["map"].get("bpm"),
                "confident_regions": sum(1 for r in regions if (r.get("confidence") or 0) >= MIN_CONFIDENCE),
                "meta": data.get("meta", {}),
            })
        except Exception:  # unreadable, or odd inside: leave it out rather than fail the list
            continue
    return sorted(items, key=lambda i: i["saved_at"], reverse=True)


def _usable(r: dict | None) -> bool:
    return bool(
        r is not None
        and (r.get("confidence") or 0) >= MIN_CONFIDENCE
        and isinstance(r.get("strength"), (int, float))
        and isinstance(r.get("strength_err"), (int, float))
        and r["strength_err"] > 0
    )


def _usable_now(r: dict | None) -> bool:
    """As _usable, or marked "weak" by the map (measured well, little pulse to follow)."""
    return _usable(r) or bool(
        r is not None
        and r.get("weak") is True
        and isinstance(r.get("strength"), (int, float))
        and isinstance(r.get("strength_err"), (int, float))
        and r["strength_err"] > 0
    )


def compare(map_result: dict, baseline: dict) -> dict:
    """Per-region change of strength against a baseline (a load_baseline() result or a bare map).

    Returns {"regions": [{"id", "change", "change_err", "significant"}], "summary": str},
    regions in map_result's order; change None where the baseline isn't confident, or
    the map now is neither confident nor "weak".
    """
    base = baseline.get("map", baseline)
    then_by_id = {r["id"]: r for r in base.get("regions", [])}
    out, changes, up, down = [], [], 0, 0
    for now in map_result.get("regions", []):
        then = then_by_id.get(now["id"])
        entry = {"id": now["id"], "change": None, "change_err": None, "significant": False}
        if _usable_now(now) and _usable(then) and then["strength"] > 0:
            s_now, e_now = float(now["strength"]), float(now["strength_err"])
            s_then, e_then = float(then["strength"]), float(then["strength_err"])
            ratio = s_now / s_then
            # Relative uncertainties of a ratio add in quadrature.
            err = ratio * math.hypot(e_now / s_now, e_then / s_then) if s_now > 0 else e_now / s_then
            z = (s_now - s_then) / math.hypot(e_now, e_then)
            entry.update(change=round(ratio - 1, 3), change_err=round(err, 3), significant=bool(abs(z) > CHANGE_Z))
            changes.append(ratio - 1)
            up += entry["significant"] and z > 0
            down += entry["significant"] and z < 0
        out.append(entry)
    return {"regions": out, "summary": _summary(len(changes), up, down, changes)}


def _summary(n: int, up: int, down: int, changes: list[float]) -> str:
    if n == 0:
        return "No regions to compare yet: a region needs a confident estimate in the baseline and a usable one now."
    median = f"median change {100 * float(np.median(changes)):+.0f}%"
    note = "Estimated, experimental; not a diagnosis."
    if up + down == 0:
        return f"No change beyond the measurement noise in {n} comparable regions ({median}). {note}"
    parts = [f"{down} weaker"] * bool(down) + [f"{up} stronger"] * bool(up)
    return (f"{up + down} of {n} comparable regions changed beyond the measurement noise: "
            f"{', '.join(parts)} ({median} across all {n}). {note}")
