"""The real phone page, started in a real browser, with a camera that answers like a real iPhone.

tests/js_phone_page.mjs serves the page's files itself (no PC server, so
nothing is recorded), opens the page in headless Chrome or Edge with a fake
camera whose reported capabilities are replaced by what the iPhone reported
(tests/fixtures_iphone_front_camera.json), taps Start and moves the zoom.

Skipped without node, without Chrome/Edge, or before `python -m pulsescape
vendor` has fetched the face model.
"""

import json
import shutil
import subprocess
from pathlib import Path

import pytest

from test_pulsepaint import find_browser

REPO = Path(__file__).resolve().parents[1]


@pytest.fixture(scope="module")
def page():
    browser = find_browser()
    if shutil.which("node") is None or not browser:
        pytest.skip("needs node and Chrome or Edge")
    if not (REPO / "web" / "vendor" / "mediapipe").is_dir():
        pytest.skip("face model not downloaded (web/vendor)")
    out = subprocess.run(
        ["node", str(REPO / "tests" / "js_phone_page.mjs"), browser,
         str(REPO / "tests" / "fixtures_iphone_front_camera.json")],
        capture_output=True, text=True, encoding="utf-8", errors="replace", cwd=REPO, timeout=240)
    assert out.returncode == 0, out.stderr
    return json.loads(out.stdout)


def test_the_page_starts_with_the_iphones_camera(page):
    """Once it didn't: "Couldn't start: undefined is not an object (evaluating 'v.max.toFixed')"."""
    assert page["problems"] == []
    started = page["started"]
    assert started["message"].startswith("Running") and started["messageIsError"] is False
    assert float(started["fps"]) > 5  # frames are being processed
    assert started["pulseButtonDisabled"] is False
    # Aiming aids are up; this PC has no motion sensors and there is no server here, and both are said.
    assert started["aimHidden"] is False and started["aimText"] == "No face found"
    assert started["aimEstimate"].startswith("Estimated heart rate (experimental")
    assert started["motion"] in ("no data", "unsupported")


def test_the_camera_panel_shows_what_the_iphone_offers(page):
    started = page["started"]
    assert started["panelHidden"] is False
    assert started["cameras"][:2] == ["Front (the browser's choice)", "Rear (the browser's choice of lens)"]
    assert len(started["cameras"]) >= 3  # plus each camera the browser lists
    controls = {c["label"]: c for c in started["controls"]}
    zoom = controls["Zoom"]
    assert (zoom["type"], zoom["min"], zoom["max"], zoom["value"]) == ("range", "1", "10", "1")
    assert controls["White balance"]["type"] == "select-one" and controls["White balance"]["value"] == "manual"
    assert controls["Focus distance (m)"]["text"] == "0.2 or more: nothing to choose"  # the one that broke it


def test_a_control_the_camera_refuses_is_said_and_the_page_carries_on(page):
    """Chrome's fake camera can't zoom: the page must say so, not stop."""
    assert page["zoomAsked"] is True
    after = page["afterZoom"]
    assert after["said"].startswith("Zoom: ")
    assert after["message"].startswith("Running") and float(after["fps"]) > 5


def test_the_picture_on_screen_is_the_frame_that_is_measured(page):
    """Seen on an iPhone's rear cameras: Safari drew the <video> at ~56% size, so the outlines sat off the face.

    The page now shows its own copy of each frame (the one the tracker and
    the colour averages read), covering the video, with the outlines in the
    very same box. (Chrome can't reproduce Safari's shrunken video; this
    checks the arrangement that makes the page independent of it.)
    """
    started = page["started"]
    assert started["layers"] == ["video", "frame", "pulse", "overlay"]  # bottom to top
    assert started["frameBox"] == started["stage"] == started["overlayBox"]  # all fill the same box
    assert started["frameSize"] == started["videoSize"] and started["frameSize"][0] > 0
    width, height = started["frameSize"]
    box_w, box_h = started["stage"]
    assert box_w / box_h == pytest.approx(width / height, rel=0.02)  # the box has the picture's shape
    assert started["framePixel"][3] == 255 and sum(started["framePixel"][:3]) > 0  # a real picture, not blank


def test_the_page_reports_where_its_time_goes(page):
    """Once a second: the cost of the camera loop lap by lap, and the pulse maths' stages.

    Seen through a stand-in for the link to the PC (js_phone_page.mjs), so these
    are the very messages a recording would hold for `pulsescape timing`.
    """
    from pulsescape import phonecost

    sent = page["sent"]
    assert sent["frames"] > 10 and sent["kinds"].get("hello") == 1
    spent = sent["loopCost"]
    assert spent is not None and sent["kinds"]["loop_cost"] >= 2  # about one a second
    assert tuple(spent["ms"]) == phonecost.LAPS and spent["frames"] > 0
    assert spent["ms"]["mesh"] > 0  # the face mesh ran, face or no face
    assert 0 < sum(spent["ms"].values()) <= spent["total_ms"] + 0.1 and spent["worst_ms"] >= spent["total_ms"]
    assert spent["view"] == "dots" and spent["maths"] is True  # what was drawn, and the phone's own maths was on
    assert spent["mesh"] == "video"  # the mesh looks at the camera picture itself (meshfeed.js)
    # No face in the stand-in camera: the page is going round its places to look (farface.js), the whole
    # picture (None) or a square cut-out of at least 320 pixels, and says which in every cost note.
    assert spent["window"] is None or spent["window"] >= 64
    # A tap on the picture says where the face is: the search looks only there until "Look everywhere".
    tap, (aimed, everywhere) = page["tap"], sent["aims"]
    assert (tap["noteBefore"], tap["noteAfter"], tap["noteAfterEverywhere"]) == (True, False, True)
    width, height = aimed["picture"]
    across = 0.75 if tap["mirrored"] else 0.25  # the front camera is shown as in a mirror: left on screen is right in the picture
    assert abs(aimed["x"] - across * width) <= 2 and abs(aimed["y"] - 0.5 * height) <= 2
    assert everywhere["x"] is None
    # The phone's own maths (a real worker here) says how long each stage took.
    said = sent["localEstimate"]
    assert said is not None and set(said["stages_ms"]) == set(phonecost.STAGES) and said["frames_ms"] >= 0
    # ...and the PC's summary reads them.
    cost = phonecost.phone_cost([{"message": spent}, {"message": said}])
    assert cost["loop"][0]["frames"] == spent["frames"] and cost["maths"]["updates"] == 1


@pytest.fixture(scope="module")
def tour_page():
    """The page opened with ?tour=3: it goes through its modes by itself, 3 s each."""
    browser = find_browser()
    if shutil.which("node") is None or not browser:
        pytest.skip("needs node and Chrome or Edge")
    if not (REPO / "web" / "vendor" / "mediapipe").is_dir():
        pytest.skip("face model not downloaded (web/vendor)")
    out = subprocess.run(
        ["node", str(REPO / "tests" / "js_phone_page.mjs"), browser,
         str(REPO / "tests" / "fixtures_iphone_front_camera.json"), "?tour=3"],
        capture_output=True, text=True, encoding="utf-8", errors="replace", cwd=REPO, timeout=300)
    assert out.returncode == 0, out.stderr
    return json.loads(out.stdout)


def test_the_automatic_run_goes_through_every_mode_by_itself(tour_page):
    """?tour: dots, nothing drawn, pulse view, then the phone's own maths off; a fixed time each, then back."""
    assert tour_page["problems"] == []
    lines = tour_page["tour"]["lines"]
    assert lines[0].startswith("Automatic run: starts when the camera has settled")  # (no face here: it begins after the wait)
    for n, name in enumerate(["dots and outlines", "nothing drawn", "pulse view", "nothing drawn, the phone's own maths off"], 1):
        assert any(line.startswith(f"Automatic run: mode {n} of 4 ({name})") for line in lines), (n, lines)
    assert lines[-1] == "Automatic run finished: 4 modes, 3 s each. You can stop now."
    # Afterwards the page is as it began (dots on, pulse view off) and still running.
    assert tour_page["tour"]["dotsButton"] == "Hide overlay" and tour_page["tour"]["pulseButton"] == "Show pulse"
    assert tour_page["tour"]["after"]["message"].startswith("Running") and float(tour_page["tour"]["after"]["fps"]) > 5

    sent = tour_page["sent"]
    # The PC is told of every switch (the recording's marks)...
    marks = sent["tour"]
    assert [(m["step"], m["view"], m["maths"], m["finished"]) for m in marks] == [
        (1, "dots", True, False), (2, "plain", True, False), (3, "pulse", True, False), (4, "plain", False, False),
        (None, "dots", True, True)]
    assert all(m["steps"] == 4 and m["seconds_each"] == 3 for m in marks)
    # ...and every cost report made during the run says which mode it belongs to, with that mode's settings.
    during = [tuple(c) for c in sent["costs"] if c[0] is not None]
    assert set(during) == {(1, "dots", True), (2, "plain", True), (3, "pulse", True), (4, "plain", False)}
    assert sent["costs"][0][0] is None and sent["costs"][-1][0] is None  # before and after the run: no mode
    for step in (1, 2, 3, 4):
        assert sum(1 for c in during if c[0] == step) >= 2
    # "Maths off" is real: the phone's own maths says nothing while mode 4 runs, and did during mode 3.
    def estimates_while(step, settle_ms):
        times = [t for t, s in sent["costTimes"] if s == step]
        return sum(1 for t in sent["estimates"] if times[0] + settle_ms < t <= times[-1])
    assert estimates_while(4, 300) == 0 and estimates_while(3, 0) >= 1


def test_the_summary_of_a_real_automatic_run_has_a_block_per_mode(tour_page):
    from pulsescape import phonecost

    # The harness keeps the steps of the reports; give each the laps of the last report to summarise them.
    laps = tour_page["sent"]["loopCost"]
    events = [{"message": {**laps, "step": step, "view": view, "maths": maths}} for step, view, maths in tour_page["sent"]["costs"]]
    loop = phonecost.phone_cost(events)["loop"]
    assert [(e["step"], e["view"], e["maths"]) for e in loop] == [(1, "dots", True), (2, "plain", True), (3, "pulse", True), (4, "plain", False)]


def run_page(*arguments, timeout=300):
    browser = find_browser()
    if shutil.which("node") is None or not browser:
        pytest.skip("needs node and Chrome or Edge")
    if not (REPO / "web" / "vendor" / "mediapipe").is_dir():
        pytest.skip("face model not downloaded (web/vendor)")
    out = subprocess.run(
        ["node", str(REPO / "tests" / "js_phone_page.mjs"), browser,
         str(REPO / "tests" / "fixtures_iphone_front_camera.json"), *arguments],
        capture_output=True, text=True, encoding="utf-8", errors="replace", cwd=REPO, timeout=timeout)
    assert out.returncode == 0, out.stderr
    return json.loads(out.stdout)


@pytest.fixture(scope="module")
def mesh_page():
    """The page opened with ?tour=mesh,3: it goes through the ways of feeding the face mesh, 3 s each."""
    return run_page("?tour=mesh,3")


def test_the_automatic_run_can_go_through_the_ways_of_feeding_the_mesh(mesh_page):
    """?tour=mesh: the real page, the real MediaPipe, in headless Chrome.

    Every way must give frames with the mesh having run, and the page must end fed as it began.
    The processor's copy of the model is left out where the page's own model already runs on
    the processor (a browser without a usable graphics chip), so both run lengths are accepted.
    """
    assert mesh_page["problems"] == []
    sent = mesh_page["sent"]
    marks = sent["tour"]
    ways = [m["mesh"] for m in marks if not m["finished"]]
    assert ways in (["video", "canvas", "half", "cpu", "video"], ["video", "canvas", "half", "video"])
    assert ("cpu" in ways) == (sent["hello"]["tracker"]["delegate"] == "GPU")
    assert all(m["view"] == "plain" and m["maths"] is True for m in marks[:-1])
    assert marks[-1]["finished"] is True and marks[-1]["mesh"] == "video"  # back to the usual way
    assert sent["hello"]["tracker"]["feed"] == "video"
    assert sent["hello"]["tracker"]["far"] is True  # the search for a far face is on unless ?far=0
    lines = mesh_page["tour"]["lines"]
    assert any(line.startswith("Automatic run: mode 2 of") and "(the mesh given our copy of the picture)" in line for line in lines)
    assert lines[-1] == f"Automatic run finished: {len(ways)} modes, 3 s each. You can stop now."
    # Each mode's cost reports name its way of feeding, and the mesh really ran in every one of them.
    for step, way in enumerate(ways, 1):
        reports = [c for c in sent["costMeshes"] if c[0] == step]
        assert len(reports) >= 2 and {c[1] for c in reports} == {way}, (step, way, reports)
        assert all(c[2] > 0 and c[4] > 0 for c in reports), (way, reports)  # frames came through, mesh time above zero
    assert sent["costMeshes"][-1][:2] == [None, "video"]
    assert mesh_page["tour"]["after"]["message"].startswith("Running") and float(mesh_page["tour"]["after"]["fps"]) > 5


@pytest.fixture(scope="module")
def broken_start():
    """The face-tracking files are missing at the first tap on Start, and there at the second."""
    return run_page("", "break-tracker")


def test_a_start_that_fails_late_switches_everything_off_again(broken_start):
    """Found in a review: a failure after the camera had opened left it running under "Couldn't start"."""
    failed = broken_start["failedStart"]
    # What happened and what to do about it (web/phone/startproblem.js), all in the one line this page has.
    assert failed["message"].startswith("The face tracking files are missing on the PC.") and failed["messageIsError"] is True
    assert "python -m pulsescape vendor" in failed["message"]
    assert failed["streams"] == 1 and failed["liveTracks"] == 0 and failed["videoHasCamera"] is False  # the camera is off
    assert failed["openLinks"] == 0 and failed["link"] == "idle"
    assert failed["startButton"] == [False, False]  # Start is there to be tapped again
    assert failed["panelHidden"] is True and failed["aimHidden"] is True


def test_after_a_failed_start_a_second_tap_starts_cleanly(broken_start):
    assert broken_start["problems"] == []
    started = broken_start["started"]
    assert started["message"].startswith("Running") and float(started["fps"]) > 5
    second = broken_start["secondStart"]
    assert second["streams"] == 2 and second["liveTracks"] == 1 and second["openLinks"] == 1  # one camera, one link: not two
    assert broken_start["sent"]["kinds"].get("hello") == 1 and broken_start["sent"]["frames"] > 10


@pytest.fixture(scope="module")
def kept_page():
    """The page opened with ?keep=1: the session is kept in the browser's own storage, then handed over on a later visit."""
    return run_page("?keep=1", "kept")


def test_a_session_is_kept_on_the_phone_and_offered_on_the_next_visit(kept_page):
    """Outdoors there is no PC: the real page, the browser's real storage (IndexedDB), in headless Chrome."""
    import re

    assert kept_page["problems"] == []
    kept = kept_page["kept"]
    assert kept["link"] == "not asked (?keep=1)" and kept["links"] == 0  # the PC was never asked
    assert re.fullmatch(r"on this phone: \d+ s, \d+\.\d MB", kept["recording"]), kept["recording"]
    assert int(kept["sentRow"]) > 10  # frames are being kept
    assert kept["panelWhileMeasuring"]["hidden"] is True  # nothing from earlier visits
    # The next visit: it says what is kept and offers to send it.
    back = kept["onReturn"]
    assert back["hidden"] is False and back["sendHidden"] is False
    assert re.fullmatch(r"Kept on this phone: 1 recording, \d+ s, \d+\.\d MB\.", back["text"]), back["text"]
    assert kept["sentWithoutPc"] == 0  # no PC in reach: nothing is tried, the button waits
    # Opened with the PC in reach: sent without a tap, confirmed by the (stand-in) PC, and only then gone from the phone.
    assert kept["afterSend"]["text"] == "Sent to the PC: made-by-the-test."
    assert kept["afterSend"]["sendHidden"] is True
    assert kept["nextVisit"]["hidden"] is True


def test_what_the_real_page_kept_is_a_recording_to_the_real_pc_side(kept_page):
    """The chunks the browser stored and sent, put through the PC's intake (pulsescape/sources/kept.py)."""
    import base64

    from fastapi.testclient import TestClient

    from pulsescape.app import create_app
    from pulsescape.recording.reader import resolve

    kept = kept_page["kept"]
    said = kept["finish"]
    assert [n for _, n, _ in kept["chunks"]] == list(range(said["chunks"])) and said["chunks"] >= 3  # in order, about one a second
    client = TestClient(create_app())
    for session, n, chunk in kept["chunks"]:
        answer = client.post(f"/api/kept/{session}/{n}", content=base64.b64decode(chunk))
        assert answer.status_code == 200 and answer.json()["next"] == n + 1, answer.text
    answer = client.post(f"/api/kept/{said['session']}/finish", json={"frames": said["frames"], "chunks": said["chunks"]})
    assert answer.status_code == 200, answer.text
    rec = resolve(answer.json()["recording"])
    frames = list(rec.frames())
    assert len(frames) == said["frames"] > 10
    assert [f.frame_index for f in frames] == list(range(len(frames)))  # from the session's very first frame, none missing
    kinds = [e["message"]["type"] for e in rec.events()]
    assert kinds[0] == "hello" and rec.meta["hello"]["session"] == said["session"] and rec.meta["hello"]["page"] == "phone"
    assert "loop_cost" in kinds  # the once-a-second reports are kept too
    assert rec.meta["kept_on_phone"]["unreadable_frames"] == 0
