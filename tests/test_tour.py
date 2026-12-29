"""The automatic run through the phone page's modes (?tour), and its summary.

The page can go through its modes by itself (what is drawn; the phone's own maths on or off),
a fixed time each, so one recording holds every mode's cost from one sitting. `pulsescape
timing` then prints one block per mode. web/phone/tour.js is the stepping, tested here in Node
and, in a real browser, in test_phone_page.py.
"""

import json
import shutil
import subprocess
from pathlib import Path

import pytest

from pulsescape import phonecost

REPO = Path(__file__).resolve().parent.parent
needs_node = pytest.mark.skipif(shutil.which("node") is None, reason="node not installed")

LAPS = {"copy": 1.0, "mesh": 8.0, "shapes": 0.5, "read": 2.0, "average": 1.5, "send": 0.5, "draw": 0.5}


@pytest.fixture(scope="module")
def js():
    out = subprocess.run(["node", str(REPO / "tests" / "js_tour.mjs")], capture_output=True, text=True, check=True, cwd=REPO,
                         encoding="utf-8")
    return json.loads(out.stdout)


@needs_node
def test_the_modes_differ_in_what_is_drawn_and_whether_the_maths_runs(js):
    assert js["all"] == ["dots/on", "plain/on", "pulse/on", "plain/off"]
    assert len(set(js["names"])) == 4
    # A page that can't do something leaves that mode out, and runs no mode twice.
    assert js["withoutRegions"] == ["dots/on", "plain/on", "plain/off"]  # no pulse view without skin regions
    assert js["withoutMaths"] == ["dots/off", "plain/off", "pulse/off"]  # ?local=0: nothing to switch off
    assert js["withoutBoth"] == ["dots/off", "plain/off"]


@needs_node
def test_the_tour_option_gives_the_seconds_per_mode(js):
    default, shortest = js["defaults"]
    #                         absent, absent, "?tour", "?tour=45", too short, unreadable, zero,   long
    assert js["seconds"] == [None, None, default, 45, shortest, default, default, 600]


@needs_node
def test_each_mode_runs_its_time_and_the_page_ends_as_it_began(js):
    assert js["before"] == {"running": False, "finished": False,
                            "text": "Automatic run: starts when the camera has settled. Hold still, face in view."}
    # 20 s each: a switch at 0, 20, 40, 60 s, and at 80 s back to the first mode, finished.
    assert js["switches"] == [[0, "dots", True, False], [20, "plain", True, False], [40, "pulse", True, False],
                              [60, "plain", False, False], [80, "dots", True, True]]
    texts = js["texts"]
    assert texts["0"] == "Automatic run: mode 1 of 4 (dots and outlines), 20 s left, then 3 more"
    assert texts["7"] == "Automatic run: mode 1 of 4 (dots and outlines), 13 s left, then 3 more"
    assert texts["19"].endswith("1 s left, then 3 more") and texts["20"].startswith("Automatic run: mode 2 of 4 (nothing drawn), 20 s left")
    assert texts["79"] == "Automatic run: mode 4 of 4 (nothing drawn, the phone's own maths off), 1 s left, the last one"
    assert texts["80"] == "Automatic run finished: 4 modes, 20 s each. You can stop now."
    assert js["after"] == {"running": False, "finished": True, "text": texts["80"], "tick": None}  # and it stays finished


@needs_node
def test_a_late_tick_skips_no_mode(js):
    # The page was busy for 35 s: the next modes still come one by one, each with its full time from then on.
    assert [s[1:3] for s in js["lateSwitches"]] == [["dots", True], ["plain", True], ["pulse", True], ["plain", False], ["dots", True]]
    assert [s[0] for s in js["lateSwitches"]] == [0, 35, 47, 60, 71] and js["lateSwitches"][-1][3] is True
    assert js["none"] == {"tick": None, "running": False}  # nothing to run: nothing happens


def cost(step, view, maths, mesh=8.0, frames=30):
    laps = {**LAPS, "mesh": mesh}
    return {"message": {"type": "loop_cost", "span_ms": 1000, "frames": frames, "face_frames": frames, "ms": laps,
                        "total_ms": sum(laps.values()), "worst_ms": 20.0, "view": view, "maths": maths, "step": step}}


def test_timing_gives_one_block_per_mode_of_the_run_and_leaves_the_rest_out():
    events = [
        cost(None, "dots", True, mesh=30.0),  # start-up, before the run: slow, and not a mode's cost
        cost(1, "dots", True), cost(1, "dots", True),
        cost(2, "plain", True, mesh=7.0),
        cost(3, "pulse", True, mesh=9.0),
        cost(4, "plain", False, mesh=6.0),
        cost(None, "dots", True, mesh=30.0),  # after the run
    ]
    loop = phonecost.phone_cost(events)["loop"]
    assert [(e["step"], e["view"], e["maths"], e["frames"]) for e in loop] == [
        (1, "dots", True, 60), (2, "plain", True, 30), (3, "pulse", True, 30), (4, "plain", False, 30)]
    assert [e["ms"]["mesh"] for e in loop] == [8.0, 7.0, 9.0, 6.0]  # the slow seconds outside the run are not in mode 1
    text = "\n".join(phonecost.format_phone_cost({"loop": loop, "maths": None}, 33.3))
    assert "camera loop, mode 1 of the automatic run: dots and outlines, the phone's own maths on (2 s, 60 frames)" in text
    assert "mode 4 of the automatic run: nothing drawn, the phone's own maths off" in text


def test_without_a_run_the_settings_are_grouped_as_before():
    loop = phonecost.phone_cost([cost(None, "dots", True), cost(None, "dots", True), cost(None, "pulse", True)])["loop"]
    assert [(e["step"], e["view"], e["frames"]) for e in loop] == [(None, "dots", 60), (None, "pulse", 30)]
    assert "automatic run" not in "\n".join(phonecost.format_phone_cost({"loop": loop, "maths": None}))


@needs_node
def test_the_second_set_of_modes_changes_only_how_the_mesh_is_fed(js):
    """?tour=mesh: the usual way, three other ways, and the usual way once more (the phone warms up meanwhile)."""
    assert js["sets"] == ["modes", "mesh"]
    assert js["meshSet"] == ["plain/on/video", "plain/on/canvas", "plain/on/half", "plain/on/cpu", "plain/on/video"]
    assert len(set(js["meshNames"])) == 5
    # A way that could not be made ready is left out; with none of them left there is nothing to compare.
    assert js["meshWithoutCpu"] == ["plain/on/video", "plain/on/canvas", "plain/on/half", "plain/on/video"]
    assert js["meshOnlyUsual"] == ["plain/on/video"]
    assert js["usualSetMeshes"] == [None] * 4  # the first set leaves the mesh as the page has it
    #                      absent,  "?tour",  "45",    "mesh", "mesh,45", "45,mesh", "modes", unknown, "mesh,1"
    assert js["setOf"] == ["modes", "modes", "modes", "mesh", "mesh", "mesh", "modes", "modes", "mesh"]
    assert js["secondsOf"] == [None, 60, 45, 60, 45, 45, 60, 60, 3]


@needs_node
def test_the_mesh_is_given_its_picture_in_the_way_asked(js):
    """web/phone/meshfeed.js: only the mesh's input changes (the camera picture, our copy, a half-size one), or the model.

    The camera picture directly is the usual way since it was timed on an iPhone (2 ms a frame less than our copy).
    """
    assert js["feeds"] == ["video", "canvas", "half", "cpu"] and js["usualFeed"] == "video"
    assert js["feedOf"] == ["video", "video", "half", "cpu", "canvas", "video", "video"]  # ?mesh=...; absent or unknown = the usual way
    feed = js["feed"]
    assert feed["beforePrepare"] == "gpu" and feed["ready"] == ["canvas", "video", "half", "cpu"]
    assert feed["calls"] == [
        ["gpu", "video", None, None, 1],  # "cpu" asked before it was made ready: the usual way
        ["gpu", "frame", 720, 1280, 10],  # canvas: our copy of the frame
        ["gpu", "video", None, None, 11],  # video: the camera picture itself
        ["gpu", "small", 360, 640, 12], ["gpu", "small", 360, 640, 13],  # half: the camera picture drawn at half size
        ["cpu", "frame", 720, 1280, 14],  # cpu: our copy, the other model
        ["cpu", "closed"]]
    assert feed["drawn"] == [["video", 0, 0, 360, 640, 360, 640]] * 2
    # Already on the processor, or the processor's copy can't be made: that way is not offered.
    assert feed["onProcessor"] == ["video", "canvas", "half"] and feed["readyFailing"] == ["video", "canvas", "half"]


def test_timing_sets_the_ways_of_feeding_the_mesh_side_by_side():
    def fed(step, mesh, ms):
        return {"message": {**cost(step, "plain", True, mesh=ms)["message"], "mesh": mesh}}

    events = [cost(None, "dots", True), fed(1, "video", 12.0), fed(2, "canvas", 9.0), fed(3, "half", 8.0), fed(4, "cpu", 20.0),
              fed(5, "video", 12.5)]
    loop = phonecost.phone_cost(events)["loop"]
    assert [(e["step"], e["mesh"], e["ms"]["mesh"]) for e in loop] == [
        (1, "video", 12.0), (2, "canvas", 9.0), (3, "half", 8.0), (4, "cpu", 20.0), (5, "video", 12.5)]
    lines = phonecost.format_phone_cost({"loop": loop, "maths": None}, 33.3)
    text = "\n".join(lines)
    # With more than one way in the recording, every block says which way it was.
    assert "mode 1 of the automatic run: nothing drawn, the phone's own maths on, the mesh given the camera picture directly (1 s" in text
    assert "mode 2 of the automatic run: nothing drawn, the phone's own maths on, the mesh given our copy of the picture (1 s" in text
    table = lines[lines.index(next(line for line in lines if "side by side" in line)):]
    assert [line.split()[-3:] for line in table[1:6]] == [
        ["12.00", "18.00", "100%"], ["9.00", "15.00", "100%"], ["8.00", "14.00", "100%"], ["20.00", "26.00", "100%"],
        ["12.50", "18.50", "100%"]]  # the other laps add 6.0
    assert "NOTE" not in text
    # A way of feeding that loses the face is said, however cheap its frames are.
    lost = fed(2, "half", 3.0)
    lost["message"]["face_frames"] = 3
    said = "\n".join(phonecost.format_phone_cost(phonecost.phone_cost([fed(1, "video", 12.0), lost])))
    assert "NOTE: a face was found in only 10% of these frames" in said
    assert "mode 3: the mesh given a half-size picture" in table[3] and "mode 5: the mesh given the camera picture directly" in table[5]
    # A recording with one way only reads as before, without the table and without naming the way:
    # one made before the probe (no "mesh" in its reports), and one made since (always "video").
    for one_way in ([cost(None, "dots", True)], [fed(None, "video", 10.0), fed(None, "video", 10.0)]):
        plain = "\n".join(phonecost.format_phone_cost(phonecost.phone_cost(one_way)))
        assert "side by side" not in plain and "the mesh given" not in plain
