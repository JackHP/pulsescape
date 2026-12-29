"""Where the phone's time goes, from what the phone itself reported in a recording.

Two reports, both sent about once a second and kept with the recording's events:

- "loop_cost" (web/phone/cost.js): the camera loop, the work done for EVERY frame, split
  into laps: copy the picture, find the face mesh, work out the shapes, read the pixels
  back, average them, send, draw. Averages per frame over that second.
- "local_estimate" (web/phone/engine-worker.js): the phone's own pulse maths, done ONCE A
  SECOND off the camera loop, with the time of each stage.

`pulsescape timing <recording>` prints the summary. It answers "which part would be worth
making cheaper?": a part that takes a fraction of a millisecond is not worth touching,
whatever it looks like in the code.

Reading the numbers: Safari's clock ticks in whole milliseconds, so single values are
coarse, but averages over hundreds of frames are right. The graphics chip works in the
background, so a lap that hands it work can return early and the wait shows in a later lap
("read" can hold part of "copy"): laps next to each other are best read together.
"""

from __future__ import annotations

from collections.abc import Iterable

import numpy as np

LAPS = ("copy", "mesh", "shapes", "read", "average", "send", "draw")
LAP_NAMES = {
    "copy": "copy the picture",
    "mesh": "face mesh",
    "shapes": "place patches and regions",
    "read": "read the pixels back",
    "average": "average the colours",
    "send": "pack and send",
    "draw": "draw over the picture",
}
STAGES = ("buffers", "reading", "trace", "tracker", "check")
STAGE_NAMES = {
    "buffers": "lay out the kept frames",
    "reading": "10 s reading",
    "trace": "cleaned trace",
    "tracker": "tracker",
    "check": "believability check",
}
VIEW_NAMES = {"pulse": "pulse view", "dots": "dots and outlines", "plain": "nothing drawn"}
# How the face mesh was given its picture (web/phone/meshfeed.js). Older recordings do not say: it
# was "canvas" then, the only way there was. Now "video" is the usual way. A block's heading names
# the way only when a recording holds more than one.
MESH_NAMES = {
    "canvas": "the mesh given our copy of the picture",
    "video": "the mesh given the camera picture directly",
    "half": "the mesh given a half-size picture",
    "cpu": "the mesh on the processor",
}


def _number(value) -> float | None:
    return float(value) if isinstance(value, (int, float)) and not isinstance(value, bool) and np.isfinite(value) else None


def phone_cost(events: Iterable[dict]) -> dict:
    """Summarise a recording's events (Recording.events()).

    Returns {"loop": [...], "maths": {...} or None}.
    loop: one entry per setting the phone ran in (what was drawn, own maths on or off, how
      the mesh was fed), in order of first appearance: {"step", "view", "maths", "mesh", "seconds", "frames",
      "face" (share of the frames in which a face was found), "ms": {lap: mean
      per frame}, "total_ms", "unnamed_ms", "worst_ms"}. Means are weighted by the frames of
      each report, so a second with fewer frames counts for less.
      "step": the mode's number in an automatic run through the modes (web/phone/tour.js,
      the page opened with ?tour), else None. When a recording holds such a run, ONLY its
      seconds are summarised: the start-up before it and whatever came after would blur the
      comparison between the modes.
    maths: {"updates", "update_ms" (median), "worst_ms", "stages_ms": {stage: mean}, "frames_ms"
      (mean time per update spent taking in the frames), "per_second_ms"}.
    """
    groups: dict[tuple, dict] = {}
    updates: list[float] = []
    stages: dict[str, list[float]] = {stage: [] for stage in STAGES}
    taking_in: list[float] = []
    for event in events:
        msg = event.get("message") or {}
        kind = msg.get("type")
        if kind == "loop_cost":
            frames = _number(msg.get("frames"))
            laps = msg.get("ms")
            if not frames or frames <= 0 or not isinstance(laps, dict):
                continue
            step = _number(msg.get("step"))
            key = (int(step) if step else None, str(msg.get("view")), bool(msg.get("maths")), str(msg.get("mesh") or "canvas"))
            g = groups.setdefault(key, {"frames": 0.0, "face": 0.0, "reports": 0, "span_ms": 0.0, "total": 0.0, "worst": 0.0,
                                        "sums": {lap: 0.0 for lap in LAPS}})
            g["frames"] += frames
            g["face"] += _number(msg.get("face_frames")) or 0.0
            g["reports"] += 1
            g["span_ms"] += _number(msg.get("span_ms")) or 1000.0
            g["total"] += frames * (_number(msg.get("total_ms")) or 0.0)
            g["worst"] = max(g["worst"], _number(msg.get("worst_ms")) or 0.0)
            for lap in LAPS:
                g["sums"][lap] += frames * (_number(laps.get(lap)) or 0.0)
        elif kind == "local_estimate":
            took = _number(msg.get("update_ms"))
            if took is None:
                continue
            updates.append(took)
            by_stage = msg.get("stages_ms")
            if isinstance(by_stage, dict):
                for stage in STAGES:
                    value = _number(by_stage.get(stage))
                    if value is not None:
                        stages[stage].append(value)
            frames_ms = _number(msg.get("frames_ms"))
            if frames_ms is not None:
                taking_in.append(frames_ms)

    loop = []
    if any(key[0] is not None for key in groups):
        groups = {key: g for key, g in groups.items() if key[0] is not None}
    for (step, view, maths, mesh), g in groups.items():
        per_frame = {lap: g["sums"][lap] / g["frames"] for lap in LAPS}
        total = g["total"] / g["frames"]
        loop.append({
            "step": step, "view": view, "maths": maths, "mesh": mesh,
            "seconds": round(g["span_ms"] / 1000.0, 1), "frames": int(g["frames"]),
            "face": round(g["face"] / g["frames"], 3),  # share of the frames in which the mesh found a face
            "ms": {lap: round(ms, 2) for lap, ms in per_frame.items()},
            "total_ms": round(total, 2),
            # Time inside the frame that no lap claimed (small bookkeeping between the laps).
            "unnamed_ms": round(total - sum(per_frame.values()), 2),
            "worst_ms": round(g["worst"], 1),
        })
    maths_report = None
    if updates:
        stage_means = {stage: round(float(np.mean(values)), 1) for stage, values in stages.items() if values}
        frames_ms = round(float(np.mean(taking_in)), 1) if taking_in else None
        maths_report = {
            "updates": len(updates),
            "update_ms": round(float(np.median(updates)), 1),
            "worst_ms": round(float(np.max(updates)), 1),
            "stages_ms": stage_means,
            "frames_ms": frames_ms,
            # What the worker costs per second of running: one update plus taking in the frames.
            "per_second_ms": round(float(np.mean(updates)) + (frames_ms or 0.0), 1),
        }
    return {"loop": loop, "maths": maths_report}


def format_phone_cost(cost: dict, frame_ms: float | None = None) -> list[str]:
    """Lines for the console. frame_ms: the time one frame has (33.4 at 30 a second), for the shares."""
    lines: list[str] = []
    several_ways = len({entry.get("mesh") or "canvas" for entry in cost["loop"]}) > 1
    for entry in cost["loop"]:
        share = f" = {entry['total_ms'] / frame_ms:.0%} of the {frame_ms:.1f} ms a frame has" if frame_ms else ""
        mode = f"mode {entry['step']} of the automatic run: " if entry.get("step") else ""
        mesh = entry.get("mesh") or "canvas"
        fed = f", {MESH_NAMES.get(mesh, 'the mesh fed: ' + mesh)}" if several_ways else ""
        lines.append(
            f"  camera loop, {mode}{VIEW_NAMES.get(entry['view'], entry['view'])}, the phone's own maths "
            f"{'on' if entry['maths'] else 'off'}{fed} ({entry['seconds']:.0f} s, {entry['frames']} frames): "
            f"{entry['total_ms']:.1f} ms a frame{share}, worst {entry['worst_ms']:.0f} ms"
        )
        if entry.get("face", 1.0) < 0.95:
            # A cheap frame is no use if the mesh did not find the face in it.
            lines.append(f"    NOTE: a face was found in only {entry['face']:.0%} of these frames")
        for lap in LAPS:
            ms = entry["ms"][lap]
            part = f"{ms / entry['total_ms']:5.0%}" if entry["total_ms"] > 0 else "    -"
            lines.append(f"    {LAP_NAMES[lap]:<28}{ms:6.2f} ms {part}")
        if abs(entry["unnamed_ms"]) >= 0.05:
            lines.append(f"    {'(between the laps)':<28}{entry['unnamed_ms']:6.2f} ms")
    if several_ways:
        # A run that changed how the mesh was fed: the one lap that matters, side by side.
        lines.append(f"  the ways of feeding the mesh, side by side (ms a frame){'':<8}mesh   whole frame   face found")
        for entry in cost["loop"]:
            mesh = entry.get("mesh") or "canvas"
            name = MESH_NAMES.get(mesh, mesh)
            where = f"mode {entry['step']}: " if entry.get("step") else ""
            lines.append(f"    {where + name:<56}{entry['ms']['mesh']:6.2f}   {entry['total_ms']:6.2f}        {entry.get('face', 0):6.0%}")
    maths = cost["maths"]
    if maths:
        lines.append(
            f"  the phone's own maths, once a second off the camera loop ({maths['updates']} "
            f"update{'' if maths['updates'] == 1 else 's'}): "
            f"{maths['update_ms']:.0f} ms an update (median), worst {maths['worst_ms']:.0f} ms"
        )
        for stage in STAGES:
            if stage in maths["stages_ms"]:
                lines.append(f"    {STAGE_NAMES[stage]:<28}{maths['stages_ms'][stage]:6.1f} ms")
        if maths["frames_ms"] is not None:
            lines.append(f"    {'taking in a second of frames':<28}{maths['frames_ms']:6.1f} ms")
            lines.append(f"    in all {maths['per_second_ms']:.0f} ms of every 1000 ms")
        elif not maths["stages_ms"]:
            lines.append("    (recorded before the stages were timed)")
    if not lines:
        lines.append("  where the phone's time went: not in this recording (made before the phone reported it)")
    return lines
