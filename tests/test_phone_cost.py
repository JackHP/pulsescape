"""Where the phone's time goes: the per-frame stopwatch on the phone and its summary on the PC.

Before making anything faster, record which part of the camera loop the time (and so the
battery) goes on. The phone reports it once a second ("loop_cost", web/phone/cost.js), its
own pulse maths reports its stages ("local_estimate"), and `pulsescape timing <recording>`
prints both (pulsescape/phonecost.py).
"""

import json
import shutil
import subprocess
from pathlib import Path

import pytest

from pulsescape import phonecost
from pulsescape.__main__ import main
from pulsescape.protocol import encode_frame
from pulsescape.recording.reader import Recording
from pulsescape.recording.writer import RecordingWriter
from tests.simphone import SIM_HELLO, simulator_frames

REPO = Path(__file__).resolve().parent.parent
needs_node = pytest.mark.skipif(shutil.which("node") is None, reason="node not installed")


def loop_cost(frames, laps, total, view="dots", maths=True, worst=20.0):
    return {"message": {"type": "loop_cost", "t_ms": 0, "span_ms": 1000, "frames": frames, "face_frames": frames,
                        "ms": laps, "total_ms": total, "worst_ms": worst, "view": view, "maths": maths}}


LAPS_A = {"copy": 1.0, "mesh": 8.0, "shapes": 0.5, "read": 2.0, "average": 1.5, "send": 0.5, "draw": 0.5}
LAPS_B = {"copy": 2.0, "mesh": 10.0, "shapes": 0.5, "read": 4.0, "average": 1.5, "send": 0.5, "draw": 0.5}


@needs_node
def test_the_stopwatch_on_the_phone_averages_each_lap_per_frame():
    out = subprocess.run(["node", str(REPO / "tests" / "js_phone_cost.mjs")], capture_output=True, text=True, check=True,
                         cwd=REPO, encoding="utf-8")
    js = json.loads(out.stdout)
    assert tuple(js["laps"]) == phonecost.LAPS  # the phone and the PC name the same laps
    assert js["empty"] is None
    first = js["first"]
    # Two frames: laps that happened in only one of them are still averaged over both.
    assert first["type"] == "loop_cost" and first["frames"] == 2 and first["face_frames"] == 1
    assert first["ms"] == {"copy": 1, "mesh": 7, "shapes": 0.25, "read": 1, "average": 0.75, "send": 0.5, "draw": 1.75}
    # The total is the whole frame, including the millisecond no lap claimed; never the time between frames.
    assert first["total_ms"] == pytest.approx((16.5 + 9) / 2) and first["worst_ms"] == 16.5
    assert first["view"] == "pulse" and first["maths"] is True and first["span_ms"] == 46
    # After a report the counting starts anew.
    assert js["second"]["frames"] == 1 and js["second"]["ms"]["mesh"] == 10 and js["second"]["ms"]["draw"] == 0
    assert js["second"]["total_ms"] == 12 and js["second"]["view"] == "dots"
    # A frame that never ended (an error in it) is not counted and does not leak into the next.
    assert js["third"]["frames"] == 1 and js["third"]["total_ms"] == 2


def test_the_summary_weighs_each_second_by_its_frames_and_keeps_settings_apart():
    events = [
        loop_cost(30, LAPS_A, 14.5),
        loop_cost(10, LAPS_B, 20.0, worst=45.0),  # a second with fewer frames counts for less
        loop_cost(30, {**LAPS_A, "draw": 3.5}, 17.5, view="pulse"),  # another view: its own entry
        loop_cost(0, LAPS_A, 14.5),  # nothing finished: ignored
        {"message": {"type": "loop_cost", "frames": 30}},  # broken: ignored
        {"message": {"type": "hello"}},
    ]
    cost = phonecost.phone_cost(events)
    dots, pulse = cost["loop"]
    assert (dots["view"], dots["maths"], dots["frames"], dots["seconds"]) == ("dots", True, 40, 2.0)
    assert dots["ms"]["mesh"] == pytest.approx((30 * 8 + 10 * 10) / 40) and dots["ms"]["read"] == pytest.approx(2.5)
    assert dots["total_ms"] == pytest.approx((30 * 14.5 + 10 * 20.0) / 40, abs=0.01) and dots["worst_ms"] == 45.0
    assert dots["unnamed_ms"] == pytest.approx(dots["total_ms"] - sum(dots["ms"].values()), abs=0.02)  # (each rounded to 0.01)
    assert pulse["view"] == "pulse" and pulse["ms"]["draw"] == 3.5 and pulse["frames"] == 30
    assert cost["maths"] is None


def test_the_summary_of_the_phones_own_maths_gives_each_stage():
    def said(update, trace, frames_ms=2.0):
        return {"message": {"type": "local_estimate", "update_ms": update, "frames_ms": frames_ms,
                            "stages_ms": {"buffers": 1.0, "reading": 1.0, "trace": trace, "tracker": 10.0, "check": 8.0}}}

    cost = phonecost.phone_cost([said(40, 20.0), said(50, 30.0), said(90, 70.0), {"message": {"type": "local_estimate"}}])
    maths = cost["maths"]
    assert maths["updates"] == 3 and maths["update_ms"] == 50 and maths["worst_ms"] == 90
    assert maths["stages_ms"] == {"buffers": 1.0, "reading": 1.0, "trace": 40.0, "tracker": 10.0, "check": 8.0}
    assert maths["frames_ms"] == 2.0 and maths["per_second_ms"] == pytest.approx(60 + 2)
    lines = "\n".join(phonecost.format_phone_cost(cost))
    assert "50 ms an update (median), worst 90 ms" in lines and "cleaned trace" in lines and "62 ms of every 1000 ms" in lines


def test_the_printed_lines_say_what_was_running_and_each_laps_share():
    cost = phonecost.phone_cost([loop_cost(30, LAPS_A, 14.5), loop_cost(30, LAPS_A, 14.5, view="plain", maths=False)])
    lines = phonecost.format_phone_cost(cost, frame_ms=33.3)
    text = "\n".join(lines)
    assert "camera loop, dots and outlines, the phone's own maths on (1 s, 30 frames): 14.5 ms a frame = 44% of the 33.3 ms" in text
    assert "camera loop, nothing drawn, the phone's own maths off" in text
    mesh = next(line for line in lines if "face mesh" in line)
    assert "8.00 ms" in mesh and "55%" in mesh
    assert "(between the laps)" in text  # 14.5 in all, 14.0 in laps
    # A recording from before the phone reported its costs says so, in one line.
    old = phonecost.format_phone_cost(phonecost.phone_cost([{"message": {"type": "hello"}}]))
    assert len(old) == 1 and "not in this recording" in old[0]
    # ...and one from before the maths' stages were timed still gives the update time.
    older = "\n".join(phonecost.format_phone_cost(phonecost.phone_cost([{"message": {"type": "local_estimate", "update_ms": 49}}])))
    assert "49 ms an update" in older and "before the stages were timed" in older


def test_the_timing_command_prints_where_the_phones_time_went(tmp_path, capsys):
    frames, _ = simulator_frames(4, bpm=72)
    writer = RecordingWriter(tmp_path / "rec", {"hello": SIM_HELLO})
    start = 1_700_000_000 * 10**9
    for i, frame in enumerate(frames):
        writer.write_frame(encode_frame(frame), start + i * 33_000_000)
        if i % 30 == 29:
            writer.write_event(loop_cost(30, LAPS_A, 14.5)["message"], start + i * 33_000_000 + 1)
            writer.write_event({"type": "local_estimate", "t_frame_ms": frame.timestamp_ms, "update_ms": 49, "frames_ms": 3.0,
                                "stages_ms": {"buffers": 1, "reading": 1, "trace": 25, "tracker": 12, "check": 9}},
                               start + i * 33_000_000 + 2)
    writer.close()
    assert sum(1 for _ in Recording(tmp_path / "rec").events()) >= 6
    main(["timing", str(tmp_path / "rec")])
    out = capsys.readouterr().out
    assert "phone processing" in out  # the report as before...
    assert "camera loop, dots and outlines" in out and "face mesh" in out and "8.00 ms" in out  # ...then the split
    assert "49 ms an update" in out and "cleaned trace" in out and "25.0 ms" in out
