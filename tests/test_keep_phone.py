"""The phone keeping a session for itself when there is no PC (web/phone/keep.js), in Node with stand-ins.

Outdoors, away from the Wi-Fi, the page measures but has nobody to send to. It then keeps the
very messages it would have sent, in the phone's own storage, and hands them over later.
tests/js_keep.mjs runs that code with a made-up clock, a stand-in for the storage, for the
link and for the PC; the chunks it makes are then sent through the PC's REAL intake
(pulsescape/sources/kept.py), so the two halves are checked against each other. The real page
with the browser's real storage is in test_phone_page.py.
"""

import base64
import datetime as dt
import json
import shutil
import subprocess
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from pulsescape.app import create_app
from pulsescape.recording.reader import resolve
from pulsescape.sources import kept

REPO = Path(__file__).resolve().parent.parent
pytestmark = pytest.mark.skipif(shutil.which("node") is None, reason="node not installed")


@pytest.fixture(scope="module")
def js():
    out = subprocess.run(["node", str(REPO / "tests" / "js_keep.mjs")], capture_output=True, text=True, check=True, cwd=REPO,
                         encoding="utf-8")
    return json.loads(out.stdout)


def test_without_a_pc_the_session_is_kept_on_the_phone_from_its_first_frame(js):
    r = js["noPc"]
    assert r["modes"] == [["phone", 1503]]  # decided once, 1.5 s after asking for the PC
    assert r["linkConnected"] is True and r["linkClosed"] is True  # the PC was asked, then left alone
    assert r["summary"]["frames"] == 150 and r["summary"]["chunks"] == 5  # 5 s at 30 a second: nothing lost while waiting
    assert r["changes"] == [1, 2, 3, 4, 5]  # a chunk about once a second
    assert r["sent"] == 150 and r["dropped"] == 0 and r["isOpen"] is False
    assert r["referenceAnswer"] is True  # a typed reference is taken ("noted"), not refused as "not connected"


def test_with_a_pc_everything_goes_there_and_nothing_is_kept(js):
    r = js["withPc"]
    assert r["modes"] == [["pc", 401]]
    assert r["stored"] == 0 and r["pending"] == 0
    assert r["pcFrames"] == 78 and r["lost"] == 12  # the frames before the PC answered are lost, as they always were
    assert r["controls"] == ["camera_report", "reference"] and r["referenceAnswer"] is True


def test_keep_can_be_forced_and_a_late_pc_does_not_split_the_session(js):
    assert js["forced"] == {"modes": [["phone", 0]], "linkConnected": False, "frames": 60, "pcFrames": 0}  # ?keep=1
    assert js["latePc"] == {"modes": [["phone", 1503]], "frames": 120, "pcFrames": 0}  # one session, one place


def test_full_storage_stops_the_keeping_and_says_so(js):
    r = js["full"]
    assert r["problem"] == "QuotaExceededError"
    assert r["summary"]["chunks"] == 2 and r["changes"] == [1, 2, "QuotaExceededError"]  # what was written stays whole
    assert r["stillPending"] == 0  # and memory does not fill up instead
    assert js["noStorage"]["problem"] == "this browser has no storage for it" and js["noStorage"]["sent"] == 0


def test_the_chunk_format_is_the_pcs(js):
    records = [(kept.CONTROL, 1.5, b'{"type":"hello"}'), (kept.FRAME, 2.25, bytes(range(200))), (kept.FRAME, 3.0, b"")]
    assert base64.b64decode(js["packed"]) == kept.pack_chunk(records)


def test_what_the_phone_kept_becomes_a_recording_on_the_real_pc_side(js):
    client = TestClient(create_app())
    summary = js["noPc"]["summary"]
    for n, chunk in enumerate(js["noPc"]["chunks"]):
        answer = client.post(f"/api/kept/{summary['session']}/{n}", content=base64.b64decode(chunk))
        assert answer.status_code == 200 and answer.json()["next"] == n + 1, answer.text
    answer = client.post(f"/api/kept/{summary['session']}/finish", json={"frames": summary["frames"], "chunks": summary["chunks"]})
    assert answer.status_code == 200, answer.text
    rec = resolve(answer.json()["recording"])
    frames = list(rec.frames())
    assert len(frames) == 150 and [f.frame_index for f in frames] == list(range(150))  # every frame, in order
    assert frames[0].face_found and frames[0].width == 720 and frames[0].patch_rgb.shape == (3, 3)
    # The control messages, in the order they were made: the hello first, then what was noted before the start.
    assert [e["message"]["type"] for e in rec.events()] == ["hello", "motion", "camera_report", "reference"]
    assert rec.meta["hello"]["page"] == "phone" and rec.meta["camera_report"] == {"type": "camera_report", "attempts": []}
    assert rec.meta["kept_on_phone"]["unreadable_frames"] == 0
    made = dt.datetime.fromtimestamp(summary["started_ms"] / 1000)  # the phone's clock, in this PC's time zone
    assert rec.name == made.strftime("%Y-%m-%d_%H-%M-%S")


def test_handing_over_sends_every_session_and_deletes_only_what_was_confirmed(js):
    r = js["handOver"]
    assert r["described"] == "2 recordings, 5 s, 0.9 MB"
    assert r["made"] == [["0d5c1b1e-js-keep-0001", 3, 90], ["0d5c1b1e-js-keep-0002", 2, 60]]  # chunks and frames, as kept
    assert [d["recording"] for d in r["result"]["done"]] == ["rec-1", "rec-2"]
    assert r["result"]["left"] == [] and r["result"]["problem"] is None and r["leftChunks"] == 0
    assert r["progressEnd"] == [5, 5] and r["progressSteps"] == 5
    # The session still being made stays.
    assert js["skipCurrent"] == {"done": ["0d5c1b1e-js-keep-0001"], "left": 0, "onPhone": ["0d5c1b1e-js-keep-0002"]}


def test_a_hand_over_that_breaks_off_loses_nothing(js):
    r = js["interrupted"]
    assert r["first"] == {"done": 0, "left": 2, "problem": "Load failed"}  # the PC went away: both still on the phone
    assert r["second"] == {"done": 2, "left": 0, "problem": None} and r["made"] == [[3, 90], [2, 60]]  # whole, once each
    # The PC restarted in between (it forgot the half it had): the phone begins that session again by itself.
    assert js["restarted"]["done"] == 2 and js["restarted"]["problem"] is None
    assert js["restarted"]["made"] == [[3, 90], [2, 60]] and js["restarted"]["calls"] == ["0", "1", "2", "0", "1", "2"]
    # Handed over before, only the answer got lost: not sent a second time.
    assert js["already"] == {"done": ["2026-01-02_12-30-05"], "calls": ["0"], "left": 0}
    # A piece gone from the phone's storage: said, nothing deleted.
    assert js["missing"] == {"done": 0, "left": 1, "problem": "a piece of a kept session is missing on the phone (2 of 3)"}


def test_the_line_on_screen_says_how_much_is_kept(js):
    assert js["described"] == ["0 recordings, 0 s, 0.0 MB", "1 recording, 45 s, 9.4 MB", "2 recordings, 5 min, 41 MB"]
