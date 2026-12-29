"""Does the browser-side pulse maths (web/engine/) say what the server says? On a recording.

`pulsescape engine-check <recording>`: the recording's bytes are replayed twice, once through
the server's own live path (livecheck.timeline: Python) and once through the JavaScript the
phone page runs when it works without a PC (tools/engine_replay.mjs, in Node). Every few
seconds both are asked what the display shows; this prints the two side by side and counts
the moments that differ. The same frames, two implementations: they should agree to the
last digit shown, and they are the same recording's numbers, so nothing here depends on the
light or the phone.

A recording made with the phone's own maths switched on also holds what the phone itself said
while it ran (its "local_estimate" messages, about one a second). Those are shown as a third
column: the answer of the real phone's browser, at the nearest moment. It is worked out at
other instants than the two replays, so it is compared loosely (rate within LIVE_TOLERANCE)
and not counted as a difference.

Estimates from an experimental setup; nothing here is a medical measurement.
"""

from __future__ import annotations

import json
import shutil
import subprocess

from . import config
from .livecheck import timeline
from .recording.reader import Recording

TOOL = config.REPO_ROOT / "tools" / "engine_replay.mjs"
RATE_TOLERANCE = 0.1  # a minute: the rates are sent to the pages rounded to 0.1
SURE_TOLERANCE = 0.01  # the tracker's sureness is rounded to 0.01
LIVE_NEAR_S = 1.5  # what the phone said live counts for a moment when it was said this close to it
LIVE_TOLERANCE = 1.5  # a minute: the phone's live answer is from up to a second earlier or later


def live_estimates(rec: Recording) -> list[dict]:
    """What the phone itself said while recording: [{"t_s" (from the first frame), "bpm", "word", "sure"}]."""
    first = next(rec.frames(), None)
    if first is None:
        return []
    out = []
    for event in rec.events():
        msg = event.get("message") or {}
        if msg.get("type") == "local_estimate" and isinstance(msg.get("t_frame_ms"), (int, float)):
            out.append({"t_s": (msg["t_frame_ms"] - first.timestamp_ms) / 1000.0, "bpm": msg.get("bpm"),
                        "word": msg.get("clarity"), "sure": msg.get("sure"), "update_ms": msg.get("update_ms")})
    return out


def javascript_rows(rec: Recording, every_s: float) -> dict:
    """tools/engine_replay.mjs on this recording: {"rows", "frames", "ms_per_update"}."""
    if shutil.which("node") is None:
        raise SystemExit("this check needs Node.js (node) on the PATH")
    out = subprocess.run(["node", str(TOOL), str(rec.dir), repr(float(every_s))], capture_output=True, text=True,
                         cwd=config.REPO_ROOT, encoding="utf-8")
    if out.returncode != 0:
        raise SystemExit(f"the JavaScript replay failed:\n{out.stderr.strip()}")
    return json.loads(out.stdout)


def compare(rec: Recording, regions, every_s: float = 5.0) -> dict:
    """{"rows": [...], "different": how many moments differ, "ms_per_update"}.

    One row per moment: t_s, "py" and "js" (each {"bpm", "word", "why", "window", "sure"}), and
    "same": the shown rate within 0.1, the same word and doubt, the 10 s reading's rate within
    0.1, the tracker's sureness within 0.01.
    """
    py = timeline(rec, regions, "pos", every_s)
    js = javascript_rows(rec, every_s)
    live = live_estimates(rec)
    rows = []
    for k in range(max(len(py), len(js["rows"]))):
        a = py[k] if k < len(py) else None
        b = js["rows"][k] if k < len(js["rows"]) else None
        one = {"t_s": (a or b)["t_s"], "py": _cell_py(a), "js": _cell_js(b)}
        one["same"] = a is not None and b is not None and _same(one["py"], one["js"])
        near = min(live, key=lambda e: abs(e["t_s"] - one["t_s"]), default=None)
        one["live"] = near if near is not None and abs(near["t_s"] - one["t_s"]) <= LIVE_NEAR_S else None
        rows.append(one)
    took = [e["update_ms"] for e in live if isinstance(e.get("update_ms"), (int, float))]
    return {"rows": rows, "different": sum(not r["same"] for r in rows), "ms_per_update": js["ms_per_update"],
            "live_estimates": len(live), "live_update_ms": sorted(took)[len(took) // 2] if took else None}


def _cell_py(row):
    if row is None:
        return None
    word = row["shown"] if row["bpm"] is not None else None  # (timeline writes "collecting" / "no estimate" there)
    return {"bpm": row["bpm"], "word": word, "why": row["why"] if row["bpm"] is not None else None,
            "window": row["window"]["bpm"], "sure": (row["guess"] or {}).get("confidence")}


def _cell_js(row):
    if row is None:
        return None
    return {"bpm": row["bpm"], "word": row["shown"], "why": row["why"] if row["bpm"] is not None else None,
            "window": row["window"]["bpm"], "sure": (row["guess"] or {}).get("confidence")}


def _near(a, b, tolerance) -> bool:
    return (a is None and b is None) or (a is not None and b is not None and abs(a - b) <= tolerance + 1e-9)


def _same(a, b) -> bool:
    return (_near(a["bpm"], b["bpm"], RATE_TOLERANCE) and a["word"] == b["word"] and a["why"] == b["why"]
            and _near(a["window"], b["window"], RATE_TOLERANCE) and _near(a["sure"], b["sure"], SURE_TOLERANCE))


def format_compare(result: dict) -> list[str]:
    def cell(c):
        if c is None:
            return "(no row)"
        rate = "-" if c["bpm"] is None else f"{c['bpm']:.1f}"
        sure = "" if c["sure"] is None else f" sure {c['sure']:.2f}"
        return f"{rate:>5} {c['word'] or 'no rate':<10}{sure}"

    with_live = bool(result.get("live_estimates"))
    lines = ["The phone's own maths (JavaScript) against the server's (Python), on the same recorded bytes:",
             f"  {'time':>5}  {'server':<27} | {'phone (replayed here)':<27} |" + ("           | what the phone itself said, live" if with_live else "")]
    for r in result["rows"]:
        line = f"  {r['t_s']:4.0f}s  {cell(r['py']):<27} | {cell(r['js']):<27} | {'same' if r['same'] else 'DIFFERENT':<9}"
        if with_live:
            said = r.get("live")
            line += " | " + ("(nothing near this moment)" if said is None else
                             cell({"bpm": said["bpm"], "word": said["word"], "sure": said["sure"]}))
        lines.append(line.rstrip())
        if not r["same"] and r["py"] and r["js"] and r["py"]["why"] != r["js"]["why"]:
            lines.append(f"         doubt: server \"{r['py']['why']}\", phone \"{r['js']['why']}\"")
    n = len(result["rows"])
    lines.append(f"  {n - result['different']} of {n} moments the same" + ("." if not result["different"] else f", {result['different']} DIFFERENT."))
    if with_live:
        pairs = [(r["js"], r["live"]) for r in result["rows"] if r.get("live") and r["js"]]
        close = sum(_near(a["bpm"], b["bpm"], LIVE_TOLERANCE) for a, b in pairs)
        words = sum(a["word"] == b["word"] for a, b in pairs)
        lines.append(f"  The phone itself, while it ran ({result['live_estimates']} estimates in the recording): its rate was within "
                     f"{LIVE_TOLERANCE:g} a minute of the replay at {close} of {len(pairs)} moments, the same word at {words}."
                     + (f" One update took {result['live_update_ms']:.0f} ms on the phone (median)." if result.get("live_update_ms") is not None else ""))
    if result["ms_per_update"] is not None:
        lines.append(f"  One update of the phone's maths took {result['ms_per_update']:.0f} ms on average in Node on this PC.")
    return lines
