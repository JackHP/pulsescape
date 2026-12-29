"""Step 3: camera lock logic (phone JS, against fake tracks) and the server's report."""

import json
import shutil
import subprocess
from pathlib import Path

import pytest

from pulsescape.sources.live import describe_camera_change, describe_camera_report

REPO = Path(__file__).resolve().parent.parent


@pytest.fixture(scope="module")
def lock_results():
    if shutil.which("node") is None:
        pytest.skip("node not installed")
    out = subprocess.run(
        ["node", str(REPO / "tests" / "js_lock_camera.mjs")],
        capture_output=True, text=True, check=True, cwd=REPO,
    )
    return json.loads(out.stdout)


def by_control(attempts):
    return {a["control"]: a for a in attempts}


def test_manual_lock_freezes_the_current_value(lock_results):
    a = by_control(lock_results["a"]["attempts"])
    assert a["exposureMode"]["result"] == "locked"
    assert a["exposureMode"]["requested"] == {"exposureMode": "manual", "exposureTime": 16.7}


def test_silently_ignored_constraint_is_reported_as_ignored(lock_results):
    a = by_control(lock_results["a"]["attempts"])
    assert a["whiteBalanceMode"]["result"] == "ignored"
    assert a["focusMode"]["result"] == "unsupported"
    assert a["frameRate"]["result"] == "locked"


def test_every_call_repeats_the_size_request_so_resolution_holds(lock_results):
    for scenario in ("a", "b"):
        assert lock_results[scenario]["callsWithoutSize"] == 0
        after = lock_results[scenario]["after"]
        assert (after["width"], after["height"]) == (720, 1280)
        assert "resolution" not in by_control(lock_results[scenario]["attempts"])


def test_fallbacks_single_shot_not_lockable_and_errors(lock_results):
    b = by_control(lock_results["b"]["attempts"])
    assert b["exposureMode"]["result"] == "not lockable"
    assert b["focusMode"]["requested"] == {"focusMode": "single-shot"}
    assert b["focusMode"]["result"] == "locked"
    assert b["frameRate"]["result"] == "error"
    assert "OverconstrainedError" in b["frameRate"]["detail"]


def test_server_prints_camera_table():
    report = {
        "capabilities": {"exposureMode": ["continuous", "manual"], "frameRate": {"min": 1, "max": 60}},
        "attempts": [
            {"control": "exposureMode", "result": "locked"},
            {"control": "whiteBalanceMode", "result": "unsupported"},
            {"control": "frameRate", "result": "locked"},
        ],
        "after": {"width": 720, "height": 1280, "frameRate": 30, "exposureTime": 16.7},
        "webcodecs": {"window": {"MediaStreamTrackProcessor": False}, "worker": {"MediaStreamTrackProcessor": True}},
    }
    text = "\n".join(describe_camera_report(report))
    assert "camera controls: 2 of 3 locked" in text
    assert "continuous, manual" in text and "1-60" in text
    assert "now 720x1280 @ 30 fps | exposureTime 16.7" in text
    assert "page no, worker yes" in text
    assert (
        describe_camera_change({"changes": {"exposureTime": [16.7, 20.1]}})
        == "camera changed by itself: exposureTime 16.7 -> 20.1"
    )
