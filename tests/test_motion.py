"""Phase 3, steps 1-3: the phone's motion sensors in the frame message and the recording,
the aiming aids (steadiness meter, the PC's estimate shown on the phone), and reference
heart rates noted for a recording."""

import asyncio
import json
import shutil
import subprocess
from pathlib import Path

import numpy as np
import pytest

from pulsescape import protocol
from pulsescape.__main__ import main
from pulsescape.frame import MOTION_DTYPE
from pulsescape.hub import Hub, estimate_for_phone
from pulsescape.protocol import ProtocolError, decode_frame, encode_frame
from pulsescape.recording.reader import Recording
from pulsescape.signal.shake import collect, format_summary, summarise
from pulsescape.sources.live import describe_motion
from tests.simphone import IDS, SIM_HELLO, synthetic_frames

REPO = Path(__file__).resolve().parent.parent
needs_node = pytest.mark.skipif(shutil.which("node") is None, reason="node not installed")


def samples(n, t0=1000.0, hz=60.0, wobble_bpm=None, size=1.0):
    m = np.zeros(n, MOTION_DTYPE)
    t = np.arange(n) / hz
    m["t_ms"] = t0 + 1000 * t
    m["age_ms"] = 3.0
    m["acc_g"] = [0.1, -9.8, 0.3]
    m["acc"] = np.nan
    if wobble_bpm is not None:  # a tremor about the x axis (tilting up and down)
        m["rot"][:, 0] = size * np.sin(2 * np.pi * wobble_bpm / 60 * t)
    return m


# --- the frame message -----------------------------------------------------------------------

def test_motion_samples_survive_the_round_trip(make_frame):
    f = make_frame(3, patches=3)
    f.motion = samples(2)
    f.motion["rot"][1] = [1.5, -2.25, 0.125]
    data = encode_frame(f)
    assert data[1] == 3 and len(data) == len(encode_frame(make_frame(3, patches=3))) + 2 * 48
    g = decode_frame(data)
    assert g.motion.dtype == MOTION_DTYPE and len(g.motion) == 2
    np.testing.assert_array_equal(g.motion["t_ms"], f.motion["t_ms"])
    np.testing.assert_array_equal(g.motion["rot"], f.motion["rot"])
    assert np.isnan(g.motion["acc"]).all()  # "not given" stays "not given"
    assert len(decode_frame(encode_frame(make_frame(4))).motion) == 0  # and a frame without any is fine


def test_older_recordings_still_read(make_frame):
    """Versions 1 and 2 had reserved bytes where the motion count is now: whatever is there, no motion."""
    data = bytearray(encode_frame(make_frame(5, patches=3)))
    data[1] = 2
    data[60:62] = (7).to_bytes(2, "little")  # junk in the old reserved bytes
    f = decode_frame(bytes(data))
    assert len(f.motion) == 0 and f.patch_count.tolist() == [4000] * 3


def test_a_message_cut_short_in_its_motion_part_is_refused(make_frame):
    f = make_frame(1, patches=1)
    f.motion = samples(3)
    with pytest.raises(ProtocolError, match="3 motion samples"):
        decode_frame(encode_frame(f)[:-10])


@pytest.fixture(scope="module")
def js():
    out = subprocess.run(["node", str(REPO / "tests" / "js_motion.mjs")], capture_output=True, text=True,
                         check=True, cwd=REPO, encoding="utf-8")
    return json.loads(out.stdout)


@needs_node
def test_the_phones_encoder_and_the_servers_decoder_agree_on_motion(js):
    data = bytes.fromhex(js["frameHex"])
    f = decode_frame(data)
    assert data[1] == protocol.VERSION and len(data) == js["frameNoMotionBytes"] + 2 * 48
    assert f.motion["t_ms"].tolist() == [1000.5, 1017.25]
    assert f.motion["age_ms"][0] == 3.25 and np.isnan(f.motion["age_ms"][1])
    np.testing.assert_array_equal(f.motion["rot"], [[0.5, -1.25, 2], [1.5, 0, -2]])
    np.testing.assert_array_equal(f.motion["acc_g"], [[0.125, -9.75, 0.25], [0, -9.5, 0.5]])
    np.testing.assert_array_equal(f.motion["acc"][0], [0.5, 0.25, -0.125])
    assert np.isnan(f.motion["acc"][1]).all()
    assert encode_frame(f) == data  # byte for byte
    # More samples than a message may carry: the newest are sent.
    assert js["tooMany"]["sent"] == js["tooMany"]["max"] and js["tooMany"]["firstT"] == 40


# --- the phone's recorder ----------------------------------------------------------------------

@needs_node
def test_the_iphone_is_asked_inside_the_tap_and_samples_are_collected(js):
    g = js["granted"]
    assert g["before"] == "off" and g["askedAtOnce"] == 1  # asked before anything was awaited
    assert g["status"] == "silent" and g["listening"] == 1  # allowed; "on" comes with the first sample
    assert g["state"]["status"] == "on" and g["state"]["total"] == 120
    assert g["state"]["rateHz"] == pytest.approx(60, abs=0.5)
    assert g["taken"] == 120 and g["takenAgain"] == 0  # each sample is handed over once
    assert g["first"]["age"] == pytest.approx(3) and g["first"]["rot"] == [0, 0, 0]
    assert g["last"]["rot"] == pytest.approx([0.5 * 119, -1.25 * 119, 2 * 119])
    assert g["last"]["accG"] == [0.1, -9.8, 0.3] and g["last"]["acc"] == [0.01, 0.02, -0.03]
    assert g["listeningAfterStop"] == 0


@needs_node
def test_the_phones_own_turning_is_known_for_the_last_second_only(js):
    # For the screen: is it the PHONE that shakes (SHAKY), or only the face's outline (reading.js)?
    t = js["turn"]
    assert t["none"] == "NaN" and t["tooFew"] == "NaN"
    assert t["walking"] == pytest.approx(20)
    assert t["tripod"] == pytest.approx(0.1)
    assert t["silent"] == "NaN" and t["afterStop"] == "NaN"


def test_refused_missing_or_broken_sensors_are_said_and_nothing_breaks(js):
    assert js["denied"]["status"] == "denied" and js["denied"]["listening"] == 0
    assert js["unsupported"] == "unsupported"
    assert js["broken"]["status"] == "error" and "not in a tap" in js["broken"]["state"]["detail"]
    n = js["noQuestion"]
    assert n["status"] == "silent" and n["afterEmpty"]["status"] == "silent" and n["afterEmpty"]["total"] == 0
    assert n["afterReal"] == "on" and n["sample"]["age"] == 1
    assert js["oddEvent"]["age"] == "NaN" and js["oddEvent"]["rot"] == ["NaN", "NaN", "NaN"]


@needs_node
def test_samples_waiting_for_a_frame_are_capped_newest_kept(js):
    c = js["capped"]
    assert c["taken"] == 512 and c["lastT"] == 699 and c["firstT"] == 188 and c["dropped"] == 188


# --- the aiming aid ----------------------------------------------------------------------------

@needs_node
def test_the_steadiness_meter_tells_propped_from_hand_held(js):
    a = js["aim"]
    steady_below, shaky_above = a["limits"]
    assert a["still"]["verdict"] == "steady" and a["still"]["speed"] == pytest.approx(0.1, rel=0.05)
    assert a["still"]["faceWidth"] == pytest.approx(300, abs=1) and a["still"]["steadiness"] > 0.9
    assert a["moving"]["verdict"] == "moving" and steady_below < a["moving"]["speed"] <= shaky_above
    assert a["shaky"]["verdict"] == "shaky" and a["shaky"]["steadiness"] == 0
    assert "prop the phone" in a["shaky"]["text"]
    assert a["noFace"]["verdict"] == "no face" and a["noFace"]["text"] == "No face found"
    assert a["halfLost"]["found"] == pytest.approx(0.5, abs=0.05)
    # Frames arriving half as often must not double the speed shown.
    assert a["slowFrames"]["speed"] == pytest.approx(0.1, rel=0.05)


@needs_node
def test_the_estimate_shown_on_the_phone_never_poses_as_more_than_it_is(js):
    e = js["estimate"]
    assert all(text.startswith("Estimated heart rate (experimental") for text in e.values())
    assert e["none"].endswith("–") and e["old"].endswith("–")  # an old number is not shown as current
    assert "about 100 a minute" in e["clear"] and "clear signal" in e["clear"]
    assert "about 71 a minute" in e["weak"] and "weak signal" in e["weak"]
    assert "133" not in e["unclear"] and "no clear pulse" in e["unclear"]  # no number without a signal
    assert "face not found" in e["lost"] and "collecting" in e["warming"] and "no frames" in e["silent"]


def test_the_hub_boils_a_result_down_for_the_phone():
    ok = {"type": "results", "status": "ok", "valid": True, "problem": None,
          "series": {"face": {"bpm": 99.6, "snr_db": 8.5, "wave": [0.0] * 300}}}
    e = estimate_for_phone(ok)
    assert e == {"type": "estimate", "status": "ok", "bpm": 99.6, "snr_db": 8.5, "clarity": "clear", "why": None,
                 "problem": None, "reading": 99.6, "source": "window"}  # (no tracker here: only the 10 s reading)
    assert estimate_for_phone({**ok, "series": {"face": {"bpm": 80, "snr_db": 1.0}}})["clarity"] == "weak"
    assert estimate_for_phone({**ok, "series": {"face": {"bpm": 80, "snr_db": -2.0}}})["clarity"] == "unclear"
    lost = estimate_for_phone({**ok, "valid": False, "problem": "face_lost"})
    assert lost["bpm"] is None and lost["problem"] == "face_lost"  # an invalid result carries no number
    assert lost["reading"] is None and lost["source"] is None
    # A rate followed over time, beside a usable 10 s reading: both go to the phone (the numeral's two halves).
    followed = estimate_for_phone({**ok, "shown": {"bpm": 97.2, "word": "likely", "why": None, "source": "tracker"}})
    assert (followed["bpm"], followed["reading"], followed["source"], followed["clarity"]) == (97.2, 99.6, "tracker", "likely")
    # ...and when that 10 s window is not usable (a jump in the light), only the followed rate does.
    jumped = estimate_for_phone({**ok, "valid": False, "problem": "jump",
                                 "shown": {"bpm": 97.2, "word": "best guess", "why": "x", "source": "tracker"}})
    assert (jumped["bpm"], jumped["reading"], jumped["source"]) == (97.2, None, "tracker")
    warming = estimate_for_phone({"type": "results", "status": "warming_up", "seconds": 4.0, "needed": 12})
    assert (warming["status"], warming["seconds"], warming["needed"], warming["bpm"]) == ("warming_up", 4.0, 12, None)


def test_the_phone_gets_the_estimate_even_with_no_viewer_open():
    async def scenario():
        hub = Hub()
        got = []

        async def send(message):
            got.append(message)

        hub.phone_session("s1", "rec", SIM_HELLO, IDS, tracker=None)
        hub.phone_listener("s1", send)
        for f in synthetic_frames(20):
            hub.phone_frame("s1", f)
        assert not hub.viewers
        await hub.update()
        hub.phone_listener("s1", None)
        await hub.update()  # nobody is listening now: nothing is computed or sent
        return got

    got = asyncio.run(scenario())
    assert len(got) == 1 and got[0]["type"] == "estimate"
    assert got[0]["bpm"] == pytest.approx(72, abs=2) and got[0]["clarity"] == "clear"
    json.dumps(got[0])


# --- the shake, read back from a recording's frames ------------------------------------------------

def frames_with_motion(make_frame, seconds, **kw):
    m = samples(int(60 * seconds), **kw)
    frames = []
    for i in range(int(30 * seconds)):
        f = make_frame(i)
        f.motion = m[2 * i: 2 * i + 2]
        frames.append(f)
    return frames


def test_the_shake_report_finds_a_tremor_and_its_rhythm(make_frame):
    frames = frames_with_motion(make_frame, 30, wobble_bpm=66, size=0.8)
    frames.insert(10, frames[9])  # a frame delivered twice must not count twice
    series = collect(frames)
    assert len(series) == 1800
    s = summarise(series)
    assert s["rate_hz"] == pytest.approx(60, abs=0.2) and s["age_ms"] == 3.0
    assert s["rhythm_bpm"] == pytest.approx(66, abs=2) and s["rhythm_share"] > 0.8
    assert s["heart_band_dps"][0] == pytest.approx(0.8 / np.sqrt(2), rel=0.05)  # tilt axis; the others are still
    assert s["heart_band_dps"][1] < 0.01 and s["heart_band_dps"][2] < 0.01
    text = "\n".join(format_summary(s, heart_bpm=67.5))
    assert "66 a minute" in text and "WARNING" in text and "holder's own heartbeat" in text
    assert "WARNING" not in "\n".join(format_summary(s, heart_bpm=100.0))


def test_no_sensors_or_too_little_is_said_plainly(make_frame):
    assert "none recorded" in format_summary(summarise(collect([make_frame(0)])))[0]
    short = format_summary(summarise(collect(frames_with_motion(make_frame, 3, wobble_bpm=66))))
    assert "60 a second" in short[0] and "too short" in short[1]


def test_the_server_log_says_what_the_sensors_are_doing():
    assert describe_motion({"status": "on", "rate_hz": 60}) == "phone motion sensors: on, 60 samples a second"
    assert "tap Allow" in describe_motion({"status": "denied"})
    assert "this browser has none" in describe_motion({"status": "unsupported"})


# --- reference heart rates -------------------------------------------------------------------------

def test_a_reference_heart_rate_can_be_noted_and_read_back(tmp_path, capsys):
    rec_dir = tmp_path / "2026-01-02_12-00-00"
    rec_dir.mkdir()
    (rec_dir / "meta.json").write_text(json.dumps({"patches": {"patches": []}}), encoding="utf-8")
    events = [
        {"t_received_ns": 1, "message": {"type": "reference", "t_ms": 5000.0, "bpm": 71, "note": "entered on the phone"}},
        {"t_received_ns": 2, "message": {"type": "reference", "bpm": "nonsense"}},
        {"t_received_ns": 3, "message": {"type": "reference", "bpm": 900}},
        {"t_received_ns": 4, "message": {"type": "camera_set", "control": "zoom"}},
    ]
    (rec_dir / "events.jsonl").write_text("".join(json.dumps(e) + "\n" for e in events), encoding="utf-8")
    main(["note", str(rec_dir), "--bpm", "74", "--text", "finger oximeter"])
    assert "reference heart rate 74 noted (finger oximeter)" in capsys.readouterr().out
    refs = Recording(rec_dir).references()
    assert refs == [
        {"bpm": 71.0, "t_ms": 5000.0, "note": "entered on the phone"},
        {"bpm": 74.0, "t_ms": None, "note": "finger oximeter"},
    ]
    with pytest.raises(SystemExit, match="between 20 and 250"):
        main(["note", str(rec_dir), "--bpm", "5"])
