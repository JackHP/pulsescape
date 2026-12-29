"""What would the live display have said during a recording? For `pulsescape analyze`.

Feeds a recording's frames, in order, through the very buffers and maths the
live server uses (pipeline.py for the 10 s window reading, livebelief.py for
the tracker's best guess and the check on both) and notes, every few
seconds, what the viewer and the phone would have shown at that moment.

Nothing here looks ahead in time: each line uses only the frames up to it,
as live.
"""

from __future__ import annotations

from .livebelief import LiveBelief, add_belief, another_view, facing_of
from .livemap import regions_check
from .pipeline import LivePipeline, compute
from .protocol import ProtocolError, decode_frame
from .signal.analyze import FACE
from .sources.replay import timeline as in_order

PROBLEMS = {"face_lost": "face not found", "gaps": "too many frames missing", "jump": "the picture or light jumped",
            "no_signal": "no pulse-like signal"}


def timeline(rec, regions, method: str = "pos", every_s: float = 5.0) -> list[dict]:
    """One dict per `every_s` of recording:

    t_s      seconds from the first frame
    bpm, shown, why   the rate on screen, its word ("clear", "likely", "best guess"...; "collecting"
             or "no estimate" when there is no rate) and the main doubt or problem
    window   the 10 s window reading on its own: {"bpm", "snr_db", "problem"}
    guess    the tracker's best guess (livebelief.LiveBelief.guess) or None
    belief   the verdict on the window reading's rate, or None
    """
    pipe = LivePipeline(rec.patch_ids)
    belief = LiveBelief(regions)
    # As a replay in the viewer: only a recording made with this server's regions can be checked.
    belief.regions_ok = (regions_check(rec.meta.get("hello") or {}, rec.meta.get("regions"))[0]
                         if rec.region_ids else False)
    facing = facing_of(rec.meta.get("hello"))
    rows, t0, next_at = [], None, every_s
    for t_ns, kind, item in in_order(rec):  # frames and the phone's messages, in the order they arrived
        if kind != "frame":
            if isinstance(item, dict) and item.get("type") == "camera_switch":
                before, facing = facing, facing_of(item)
                if another_view(before, facing):  # as the hub does live: another view, start afresh
                    pipe.new_picture()
                    belief.new_picture()
            continue
        try:
            frame = decode_frame(item, t_ns)
        except ProtocolError:
            continue
        pipe.add(frame)
        belief.add(frame)
        t0 = frame.timestamp_ms if t0 is None else t0
        t = (frame.timestamp_ms - t0) / 1000.0
        if t < next_at:
            continue
        next_at += every_s
        result = add_belief(compute(pipe.snapshot(), method), belief, belief.snapshot())
        face = (result.get("series") or {}).get(FACE) or {}
        show = result["shown"]
        collecting = result.get("status") == "warming_up"
        row = {"t_s": round(t, 1), "bpm": show["bpm"], "shown": show["word"], "why": show["why"],
               "window": {"bpm": face.get("bpm"), "snr_db": face.get("snr_db"),
                          "problem": "collecting" if collecting else result.get("problem")},
               "guess": result.get("guess"), "belief": result.get("belief")}
        if show["bpm"] is None:
            row["shown"] = "collecting" if collecting else "no estimate"
            row["why"] = None if collecting else PROBLEMS.get(result.get("problem"), result.get("problem"))
        rows.append(row)
    return rows


def format_timeline(rows: list[dict]) -> list[str]:
    """Console lines: the table, then how often each word was shown."""
    if not rows:
        return ["What the live display would have shown: nothing (recording shorter than 5 s)."]
    lines = ["What the live display would have shown (each line uses only the frames before it):",
             f"  {'time':>5}  {'shown':>5}  {'as':<11} | {'10 s reading':<22} | {'followed over time':<18} | doubt or problem"]
    for r in rows:
        w, g = r["window"], r["guess"]
        bpm = f"{r['bpm']:.0f}" if r["bpm"] is not None else "-"
        if w["bpm"] is not None:
            reading = f"{w['bpm']:.1f} at {w['snr_db']:.1f} dB"
            if r["belief"] is not None:
                reading += f", {'believed' if r['belief']['believed'] else 'not believed'}"
        else:
            reading = PROBLEMS.get(w["problem"], w["problem"] or "-")
        followed = f"{g['bpm']:.1f} (sure {g['confidence']:.2f})" if g else "-"
        lines.append(f"  {r['t_s']:4.0f}s  {bpm:>5}  {r['shown']:<11} | {reading:<22} | {followed:<18} | {r['why'] or ''}")
    words = [r["shown"] for r in rows]
    counted = ", ".join(f"{w} {words.count(w)}" for w in ("clear", "likely", "best guess", "weak", "unclear",
                                                           "no estimate", "collecting") if words.count(w))
    lines.append(f"  of {len(rows)} moments: {counted}.")
    lines.append("  The number shown is the rate followed over time whenever there is one. clear = the 10 s reading "
                 "stands out of the noise, is believable as a pulse and agrees with it (within 3 a minute); likely = "
                 "the followed rate is settled (the tracker is at least 0.7 sure); best guess = shown anyway, not confirmed.")
    return lines
