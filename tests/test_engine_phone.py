"""The phone working without a PC: the whole live path in JavaScript against the server's, and the offline copy.

The pieces have their own tests (test_engine_window.py, test_engine_track.py,
test_engine_believe.py). Here a made-up session is recorded exactly as the phone sends it (the
frame messages' bytes) and replayed through both implementations: the server's live path in
Python and the phone's LiveEngine in JavaScript (web/engine/live.js, run in Node). They must
show the same rate and the same word at every moment.
"""

import json
import re
import shutil
import subprocess
from pathlib import Path

import pytest

from pulsescape import config, enginecheck
from pulsescape.protocol import encode_frame
from pulsescape.recording.reader import Recording
from pulsescape.recording.writer import RecordingWriter
from pulsescape.regions import load_regions
from tests.simphone import SIM_HELLO, simulator_frames

REPO = Path(__file__).resolve().parent.parent
needs_node = pytest.mark.skipif(shutil.which("node") is None, reason="node not installed")


def record(tmp_path, seconds, bpm, switch_at=None, hello=None, said=None):
    """A recording of a made-up face, written as the server writes one. switch_at: the frame at
    which the phone says it switched from the front to the rear camera. said: {frame number:
    what the phone's own maths reported then (a local_estimate message without its times)}."""
    frames, _ = simulator_frames(seconds, bpm=bpm)
    hello = hello or {**SIM_HELLO, "camera": {**SIM_HELLO["camera"], "facingMode": "user"}}
    writer = RecordingWriter(tmp_path / "rec", {
        "hello": hello,
        "patches": json.loads((REPO / "shared" / "patches.json").read_text(encoding="utf-8")),
        "regions": json.loads((REPO / "shared" / "regions.json").read_text(encoding="utf-8")),
    })
    start = 1_700_000_000 * 10**9
    for i, frame in enumerate(frames):
        if i == switch_at:
            writer.write_event({"type": "camera_switch", "settings": {"facingMode": "environment", "width": 720, "height": 1280}},
                               start + i * 33_000_000 - 1)
        writer.write_frame(encode_frame(frame), start + i * 33_000_000)
        if said and i in said:
            writer.write_event({"type": "local_estimate", "t_frame_ms": frame.timestamp_ms, "update_ms": 80, **said[i]},
                               start + i * 33_000_000 + 1)
    writer.close()
    return Recording(tmp_path / "rec")


@needs_node
def test_the_phones_own_maths_shows_what_the_server_shows(tmp_path):
    result = enginecheck.compare(record(tmp_path, 40, bpm=72), load_regions(), every_s=2.5)
    rows = result["rows"]
    assert len(rows) >= 14 and result["different"] == 0, enginecheck.format_compare(result)
    # ...and it is a real comparison: a rate from early on, settling at the made-up face's 72, "clear" at the end.
    assert rows[1]["js"]["bpm"] is not None and rows[-1]["js"]["bpm"] == pytest.approx(72, abs=2)
    assert rows[-1]["js"]["word"] == rows[-1]["py"]["word"] == "clear"
    assert {r["js"]["word"] for r in rows} >= {"clear"} and all(r["js"]["sure"] == r["py"]["sure"] for r in rows)
    text = "\n".join(enginecheck.format_compare(result))
    assert f"{len(rows)} of {len(rows)} moments the same." in text and "DIFFERENT" not in text


@needs_node
def test_a_switch_to_the_rear_camera_starts_afresh_on_the_phone_too(tmp_path):
    result = enginecheck.compare(record(tmp_path, 30, bpm=66, switch_at=20 * 30), load_regions(), every_s=2.5)
    assert result["different"] == 0, enginecheck.format_compare(result)
    after = [r for r in result["rows"] if 20 < r["t_s"] <= 23]
    assert after and all(r["js"]["bpm"] is None for r in after)  # nothing carried over from the other view


@needs_node
def test_what_the_phone_itself_said_is_shown_next_to_the_replays(tmp_path):
    # A recording made with the phone's own maths on holds its answers; engine-check lines them up.
    said = {i: {"bpm": 72.3, "clarity": "clear", "why": None, "status": "ok", "sure": 0.9} for i in range(15 * 30, 30 * 30, 30)}
    said[20 * 30] = {"bpm": 85.0, "clarity": "best guess", "why": "x", "status": "ok", "sure": 0.2}  # one that is off
    result = enginecheck.compare(record(tmp_path, 30, bpm=72, said=said), load_regions(), every_s=5.0)
    assert result["different"] == 0 and result["live_estimates"] == 15 and result["live_update_ms"] == 80
    by_time = {r["t_s"]: r["live"] for r in result["rows"]}
    assert by_time[5.0] is None and by_time[25.0]["bpm"] == 72.3 and by_time[20.0]["bpm"] == 85.0
    text = "\n".join(enginecheck.format_compare(result))
    assert "what the phone itself said, live" in text and "(nothing near this moment)" in text
    assert "within 1.5 a minute of the replay at 2 of 3 moments, the same word at 2." in text
    assert "One update took 80 ms on the phone (median)." in text


def test_a_difference_is_reported(monkeypatch, tmp_path):
    rec = record(tmp_path, 14, bpm=72)
    regions = load_regions()
    if shutil.which("node") is None:
        pytest.skip("node not installed")
    real = enginecheck.javascript_rows(rec, 5.0)
    real["rows"][-1]["bpm"] = (real["rows"][-1]["bpm"] or 0) + 0.3
    monkeypatch.setattr(enginecheck, "javascript_rows", lambda rec, every_s: real)
    result = enginecheck.compare(rec, regions, 5.0)
    assert result["different"] == 1 and "DIFFERENT" in "\n".join(enginecheck.format_compare(result))


def test_the_offline_copy_lists_every_file_the_phone_page_needs():
    # web/phone/sw.js keeps a copy of these on the phone. A file added to the page or to the
    # pulse maths must be added to its list, or the page breaks when the PC is off.
    text = (config.WEB_DIR / "phone" / "sw.js").read_text(encoding="utf-8")
    listed = set(re.findall(r'"(/[^"]*)"', text.split("const FILES = [", 1)[1].split("];", 1)[0]))
    needed = {"/phone/"}
    needed |= {f"/phone/{p.name}" for p in (config.WEB_DIR / "phone").glob("*.js") if p.name != "sw.js"}
    needed |= {f"/engine/{p.name}" for p in (config.WEB_DIR / "engine").glob("*.js")}
    needed |= {"/shared/patches.json", "/shared/regions.json"}
    # The page in the new look (next.html) and what it shares with the PC's screen (web/ui/).
    needed |= {"/phone/next.html", "/ui/flags.js", "/ui/numeral.js", "/ui/reading.js", "/ui/tokens.css"}
    needed |= {"/phone/walk.html"}  # the walking page (the new look, the page to use)
    for script in ("panel.js", "walk.js"):
        for line in (config.WEB_DIR / "phone" / script).read_text(encoding="utf-8").splitlines():
            if line.startswith("import ") and '"/ui/' in line:
                assert line.split('"')[1] in needed, f"{script} imports {line.split(chr(34))[1]}: add it to sw.js"
    vendor = config.WEB_DIR / "vendor" / "mediapipe"  # downloaded by `pulsescape vendor`, not in git
    if not vendor.is_dir():
        assert {p for p in listed if not p.startswith("/vendor/")} == needed
        return
    needed |= {"/vendor/fonts/archivo.woff2"}  # the new look's font (also from `pulsescape vendor`)
    needed |= {"/vendor/mediapipe/" + p.relative_to(vendor).as_posix() for p in vendor.rglob("*") if p.is_file()}
    assert listed == needed
    for path in listed - {"/phone/"}:  # and every one of them exists where the server serves it from
        root = config.SHARED_DIR if path.startswith("/shared/") else config.WEB_DIR
        assert (root / path.removeprefix("/shared/").lstrip("/")).is_file(), path


@needs_node
def test_the_worker_on_the_phone_answers_like_the_server_and_the_page_keeps_its_answer(tmp_path):
    rec = record(tmp_path, 25, bpm=72)
    out = subprocess.run(["node", str(REPO / "tests" / "js_engine_worker.mjs"), str(rec.dir)], capture_output=True, text=True,
                         check=True, cwd=REPO, encoding="utf-8")
    js = json.loads(out.stdout)
    w = js["worker"]
    # The worker (web/phone/engine-worker.js): fed the frame messages' bytes, it answers with the
    # same "estimate" message the server sends, once per interval and only when frames came.
    assert w["first"] == {"type": "ready"} and w["fetched"] == ["/shared/regions.json"]
    assert w["quiet"] == 0 and w["estimates"] >= 1 and w["afterIdle"] == 0
    last = w["last"]
    assert last["estimate"]["type"] == "estimate" and last["estimate"]["bpm"] == pytest.approx(72, abs=2)
    assert last["estimate"]["clarity"] in ("clear", "likely") and last["guess"]["confidence"] >= 0.7
    frames = list(rec.frames())
    assert last["t_frame_ms"] == frames[-2].timestamp_ms and last["update_ms"] > 0  # (the last frame is sent after the switch)
    # Where the update's time went, stage by stage: every stage is
    # named, and together they are no more than the whole update.
    stages = last["stages_ms"]
    assert set(stages) == {"buffers", "reading", "trace", "tracker", "check"} and all(ms >= 0 for ms in stages.values())
    assert stages["trace"] > 0 and stages["tracker"] > 0 and sum(stages.values()) <= last["update_ms"] + 0.5
    assert last["frames_ms"] >= 0
    # A switch to the rear camera: nothing of the old view is left.
    assert w["fresh"]["estimate"]["bpm"] is None and w["fresh"]["estimate"]["status"] == "warming_up"
    assert w["fresh"]["t_frame_ms"] == frames[-1].timestamp_ms
    # The page's side (web/phone/local.js).
    p = js["page"]
    assert p["url"] == "phone/engine-worker.js" and p["options"] == {"type": "module"}
    assert p["start"] == {"type": "start", "patches": 3, "regions": True, "hello": {"type": "hello"}, "everyMs": p["everyMs"]}
    assert p["frame"] == {"type": "frame", "bytes": [1, 2, 3, 4], "isCopy": True, "transferred": 1, "originalStillWhole": 4}
    assert p["camera"] == {"type": "camera", "message": {"type": "camera_switch"}}
    assert p["heard"] == 1 and p["afterEstimate"] == {"latest": {"type": "estimate", "bpm": 71.5}, "updateMs": 60}
    assert p["problems"][0] == "no regions" and p["stopped"] and p["messagesAfterFailure"] == 3  # a failure stops it, quietly
    assert p["withoutWorkers"] and len(p["problems"]) == 2  # no Worker in this browser: said, and the page goes on
