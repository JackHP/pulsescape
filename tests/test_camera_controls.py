"""Camera control on the phone (web/phone/camera.js): the controls a camera offers, and setting them.

tests/js_camera_controls.mjs runs the phone's code against fake cameras that
behave like Safari (each applyConstraints replaces everything asked before;
what the camera can't do is skipped silently) and prints what happened.
"""

import json
import shutil
import subprocess
from pathlib import Path

import pytest

from pulsescape.sources.live import describe_camera_set, describe_camera_switch

REPO = Path(__file__).resolve().parents[1]


@pytest.fixture(scope="module")
def r():
    if shutil.which("node") is None:
        pytest.skip("node not installed")
    out = subprocess.run(["node", str(REPO / "tests" / "js_camera_controls.mjs")], capture_output=True, text=True, encoding="utf-8",
                         cwd=REPO, timeout=60)
    assert out.returncode == 0, out.stderr
    return json.loads(out.stdout)


def by_name(controls):
    return {c["name"]: c for c in controls}


def test_the_iphones_front_camera_offers_zoom_and_white_balance(r):
    """Built from exactly what a real iPhone reported."""
    c = by_name(r["iphoneFront"])
    assert list(c) == ["zoom", "focusDistance", "whiteBalanceMode", "backgroundBlur"]  # zoom first
    assert (c["zoom"]["kind"], c["zoom"]["min"], c["zoom"]["max"], c["zoom"]["value"]) == ("range", 1, 10, 1)
    assert 0 < c["zoom"]["step"] <= 0.1  # Safari gives no step: fine enough to zoom smoothly
    assert c["whiteBalanceMode"]["kind"] == "choice" and c["whiteBalanceMode"]["options"] == ["manual", "continuous"]
    # Offered, but with nothing to choose: shown, not adjustable.
    assert c["focusDistance"]["kind"] == "readonly" and c["backgroundBlur"]["kind"] == "readonly"


def test_every_control_a_camera_offers_becomes_a_control_on_the_page(r):
    c = by_name(r["rear"])
    assert list(c)[:2] == ["zoom", "torch"]
    assert c["torch"]["kind"] == "toggle" and c["torch"]["value"] is False
    assert c["focusMode"]["kind"] == "choice"
    assert (c["focusDistance"]["kind"], c["focusDistance"]["step"]) == ("range", 0.1)  # the camera's own step
    assert c["colorTemperature"]["kind"] == "range"
    assert c["someNewThing"]["kind"] == "range"  # one we never heard of still appears, under its own name
    assert not {"deviceId", "width", "height", "frameRate", "facingMode"} & set(c)  # not controls


def test_a_setting_survives_the_next_one(r):
    """applyConstraints replaces everything: the zoom must be re-sent when the torch is switched on."""
    z = r["zoomThenTorch"]
    assert z["zoom"] == {"result": "set", "value": 3}
    assert z["settings"]["zoom"] == 3 and z["settings"]["torch"] is True
    assert z["lastCall"]["advanced"] == [{"zoom": 3}, {"torch": True}]
    assert z["callsWithoutSize"] == 0  # and the size request, or Safari drops to a default resolution


def test_settings_and_the_automatic_lock_keep_each_other(r):
    w = r["withLock"]
    assert dict(w["attempts"])["exposureMode"] == "locked"
    assert w["afterLock"]["zoom"] == 3 and w["afterLock"]["torch"] is True  # the lock didn't undo them
    assert w["zoom2"] == {"result": "set", "value": 5}
    assert w["afterZoom2"]["exposureMode"] == "manual" and w["afterZoom2"]["focusMode"] == "manual"  # nor zoom the lock
    # Exposure time lives inside the exposure lock's setting: changed there, not asked for twice.
    inside = r["insideLock"]
    assert inside["exposure"] == {"result": "set", "value": 8}
    assert inside["sets"]["exposureMode"] == {"exposureMode": "manual", "exposureTime": 8}
    assert "exposureTime" not in inside["sets"]
    assert inside["settings"]["zoom"] == 5


def test_a_control_chosen_after_the_lock_goes_ahead_of_it(r):
    # A real iPhone ignored a zoom that was listed after the white-balance lock.
    a = r["afterLockOrder"]
    assert "exposureMode" in a["locked"] and "focusMode" in a["locked"]
    assert a["zoom"] == {"result": "set", "value": 2.45}
    assert a["zoomAgain"] == {"result": "set", "value": 3.55}
    assert a["settings"]["zoom"] == 3.55 and a["settings"]["torch"] is True
    assert a["settings"]["exposureMode"] == "manual" and a["settings"]["focusMode"] == "manual"  # the lock still holds
    assert a["order"][:2] == ["zoom", "torch"] and set(a["order"][2:]) >= {"exposureMode", "focusMode"}


def test_what_the_camera_ignores_or_refuses_is_said_and_not_kept(r):
    f = r["failures"]
    assert f["ignored"] == {"result": "ignored", "value": "continuous"}
    assert f["refused"]["result"] == "error" and "OverconstrainedError" in f["refused"]["detail"]
    assert f["sets"] == ["zoom"] and f["zoomStill"] == 2  # the earlier zoom is untouched


def test_the_torch_is_reported_as_unconfirmed(r):
    """Safari switches the torch on but may still report it as off."""
    assert r["torchUnconfirmed"] == {"torch": {"result": "sent", "value": True}, "kept": True}
    assert r["zoomThenTorch"]["torch"]["result"] == "sent"


def test_a_change_made_on_purpose_is_not_reported_as_the_camera_changing_by_itself(r):
    w = r["watcher"]
    assert w["afterOwnChange"] == 0
    assert w["afterAuto"] == [{"exposureTime": [16.7, 20.1]}]
    assert w["afterStop"] == 1  # nothing more once the camera is closed


def test_everything_the_iphone_reported_can_be_printed(r):
    """Seen on a real iPhone: focusDistance came as {min: 0.2}, no max, and the page failed to start on 'v.max.toFixed'."""
    f = r["formats"]
    assert f["focusDistance"] == "0.2 or more"
    assert f["zoom"] == "1–10" and f["frameRate"] == "1–60"
    assert f["whiteBalanceMode"] == "manual, continuous" and f["backgroundBlur"] == "false"
    assert all(isinstance(text, str) and text for text in f.values())
    assert r["formatsOdd"] == ["–", "–", "{}", "up to 3", "1–10.12", "0.3", "true, false", "manual"]


def test_front_or_rear_is_read_from_the_camera(r):
    assert r["facing"] == ["environment", "environment", "user", None]


def test_server_logs_what_was_set_and_switched():
    assert (describe_camera_set({"control": "zoom", "requested": 3, "result": "set", "value": 3})
            == "camera control set on the phone: zoom = 3 (camera now reports 3)")
    assert "IGNORED by the camera (still continuous)" in describe_camera_set(
        {"control": "whiteBalanceMode", "requested": "manual", "result": "ignored", "value": "continuous"})
    assert "can't confirm" in describe_camera_set({"control": "torch", "requested": True, "result": "sent"})
    assert describe_camera_set({"control": "iso", "requested": 800, "result": "error", "detail": "nope"}).endswith(
        "iso = 800: error (nope)")
    line = describe_camera_switch({"label": "Back Telephoto Camera", "settings": {
        "facingMode": "environment", "width": 720, "height": 1280, "frameRate": 30, "zoom": 2}})
    assert line == "camera switched on the phone: Back Telephoto Camera (rear), 720x1280 @ 30 fps, zoom 2"
