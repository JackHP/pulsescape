"""The slow look at a whole recording, for `pulsescape analyze <recording> --deep`.

Live, the tracker (signal/track.py) can only use what has happened so far.
Afterwards the whole recording is there, so every moment can be judged with
what came before AND after it (track.follow_whole). That fills in the
stretches where the pulse was hidden for a while, and it does away with the
wild first guesses of the live display, which had only a few seconds to go
on. It is not what was on screen: for that see livecheck.py.

Measured on two hand-held telephoto recordings with a reference rate:
within 3 a minute of the reference in 82% and 48% of moments, against 70%
and 42% for the live pass; worst miss 9 and 10, against 55 and 62.

A switch between the front and the rear camera splits the recording: the
picture then shows another view (usually another face), so each view is
followed on its own, as the live server does.

Estimates from an experimental setup; nothing here is a medical measurement.
"""

from __future__ import annotations

import numpy as np

from .livebelief import MIN_MEASURED, LiveBelief, another_view, facing_of
from .livemap import regions_check
from .protocol import ProtocolError, decode_frame
from .signal import clean, track
from .sources.replay import timeline as in_order

FACING = {"user": "front camera", "environment": "rear camera"}


def views(rec, regions) -> list[dict]:
    """The recording's frames, split where the camera was switched between front and rear.

    One dict per view: {"start_s" (from the recording's first frame), "start_ms" (the phone's
    clock), "facing", "snap" (livebelief.BeliefSnapshot of ALL its frames)}.
    Empty list when the recording carries no colours for this server's skin regions.
    """
    if not rec.region_ids or regions_check(rec.meta.get("hello") or {}, rec.meta.get("regions"))[0] is False:
        return []
    keep = LiveBelief(regions, buffer_s=None)
    keep.regions_ok = True
    facing = facing_of(rec.meta.get("hello"))
    out, t0, started = [], None, None

    def close():
        snap = keep.snapshot()
        if len(snap.t_ms):
            out.append({"start_s": (started - t0) / 1000.0, "start_ms": started, "facing": facing, "snap": snap})

    for t_ns, kind, item in in_order(rec):
        if kind != "frame":
            if isinstance(item, dict) and item.get("type") == "camera_switch":
                after = facing_of(item)
                if another_view(facing, after):
                    close()
                    keep.new_picture()
                    started = None
                facing = after
            continue
        try:
            frame = decode_frame(item, t_ns)
        except ProtocolError:
            continue
        if keep.add(frame):
            t0 = frame.timestamp_ms if t0 is None else t0
            started = frame.timestamp_ms if started is None else started
    close()
    return out


def follow_view(snap) -> dict | None:
    """track.follow_whole on one view's frames; None when nothing can be said."""
    if len(snap.t_ms) < 2 or not snap.with_regions:
        return None
    t = snap.t_ms / 1000.0
    usable = snap.face & ((snap.count > 0).mean(axis=1) >= track.P["min_fraction"])
    trace, weight = clean.clean_trace(t, snap.rgb, snap.count)
    return track.follow_whole(t, trace, weight, snap.face, usable, snap.move, snap.aspect)


def deep(rec, regions, every_s: float = 5.0) -> list[dict]:
    """One dict per view of the recording:

    start_s, start_ms, facing   where the view starts (seconds from the first frame; the
              phone's clock) and which camera
    rows      every `every_s`: {"t_s" (from the recording's first frame), "bpm", "confidence",
              "measured"}; bpm None where under half of those 10 s were measured
    found     track.follow_whole's arrays (None when nothing could be said)
    """
    out = []
    for view in views(rec, regions):
        found = follow_view(view["snap"])
        rows = []
        if found is not None:
            start = view["start_s"]
            for at in np.arange(np.ceil((start + found["t_s"][0]) / every_s) * every_s, start + found["t_s"][-1] + 1e-6, every_s):
                k = int(np.argmin(np.abs(start + found["t_s"] - at)))
                seen = found["measured"][k] >= MIN_MEASURED
                rows.append({"t_s": float(at), "bpm": float(found["bpm"][k]) if seen else None,
                             "confidence": float(found["confidence"][k]), "measured": float(found["measured"][k])})
        out.append({"start_s": view["start_s"], "start_ms": view["start_ms"], "facing": view["facing"],
                    "rows": rows, "found": found})
    return out


def reference_for(result: list[dict], k: int, references: list[dict] | None) -> float | None:
    """The reference rate that belongs to view k, or None.

    A reference noted on the phone carries the time it was noted at: it belongs to the view
    on screen then (the holder's face on the front camera has another heart than the subject
    on the rear one). A reference added afterwards has no time: it is taken for the last view.
    """
    mine = []
    for r in references or []:
        if r.get("t_ms") is None:
            owner = len(result) - 1
        else:
            owner = max((i for i, v in enumerate(result) if v["start_ms"] <= r["t_ms"]), default=0)
        if owner == k:
            mine.append(r["bpm"])
    return float(np.median(mine)) if mine else None


def format_deep(result: list[dict], references: list[dict] | None = None) -> list[str]:
    """Console lines: per view a table and a summary; with a reference rate, how close it came."""
    lines = ["The deep pass: the whole recording followed forward and backward (not what was on screen; "
             "estimated, experimental):"]
    if not result:
        return lines + ["  nothing to follow: this recording carries no colours for this server's skin regions."]
    for k, view in enumerate(result):
        ref = reference_for(result, k, references)
        name = FACING.get(view["facing"], "camera")
        lines.append(f"  {name}, from {view['start_s']:.0f} s:" if len(result) > 1 or view["start_s"] > 1 else f"  {name}:")
        found = view["found"]
        if found is None:
            lines.append("    too little face to say anything.")
            continue
        lines.append(f"    {'time':>5}  {'rate':>5}  how sure")
        for r in view["rows"]:
            rate = f"{r['bpm']:.1f}" if r["bpm"] is not None else "-"
            note = "" if r["bpm"] is not None else "  (too little measured here)"
            lines.append(f"    {r['t_s']:4.0f}s  {rate:>5}  {r['confidence']:.2f}{note}")
        seen = found["measured"] >= MIN_MEASURED
        if not seen.any():
            lines.append("    under half of every 10 s was measured: no rate.")
            continue
        bpm = found["bpm"][seen]
        low, mid, high = np.percentile(bpm, [25, 50, 75])
        lines.append(f"    rate: median {mid:.1f}, half of the time between {low:.1f} and {high:.1f}, "
                     f"lowest {bpm.min():.1f}, highest {bpm.max():.1f}; mean sureness {found['confidence'][seen].mean():.2f}.")
        if ref is not None:
            miss = np.abs(bpm - ref)
            lines.append(f"    against the reference of {ref:.0f}: within 3 a minute in {100 * np.mean(miss <= 3):.0f}% of moments, "
                         f"within 5 in {100 * np.mean(miss <= 5):.0f}%, median miss {np.median(miss):.1f}, worst {miss.max():.0f}. "
                         "(One number for the whole view: a rate that really changed counts as a miss.)")
    return lines
