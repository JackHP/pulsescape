"""The binary frame format: Python round trips, error handling, and JS <-> Python agreement."""

import math
import shutil
import subprocess
from pathlib import Path

import numpy as np
import pytest

from pulsescape import protocol
from pulsescape.protocol import ProtocolError, decode_frame, encode_frame

REPO = Path(__file__).resolve().parent.parent


def assert_frames_equal(a, b):
    for name in ("frame_index", "presented_frames", "width", "height", "face_found"):
        assert getattr(a, name) == getattr(b, name), name
    for name in ("t_callback_ms", "t_capture_ms", "t_media_ms", "t_send_ms"):
        x, y = getattr(a, name), getattr(b, name)
        assert (math.isnan(x) and math.isnan(y)) or x == y, name
    assert b.processing_ms == pytest.approx(a.processing_ms)
    np.testing.assert_array_equal(a.landmarks, b.landmarks)
    np.testing.assert_array_equal(a.patch_rgb, b.patch_rgb)
    np.testing.assert_array_equal(a.patch_clipped, b.patch_clipped)
    np.testing.assert_array_equal(a.patch_count, b.patch_count)
    if a.transform is None:
        assert b.transform is None
    else:
        np.testing.assert_array_equal(a.transform, b.transform)


def test_round_trip_with_face_and_patches(make_frame):
    f = make_frame(7, patches=3)
    data = encode_frame(f)
    assert len(data) == 64 + 478 * 12 + 16 * 4 + 3 * 20
    assert_frames_equal(f, decode_frame(data))


def test_round_trip_without_face(make_frame):
    f = make_frame(3, face=False)
    g = decode_frame(encode_frame(f))
    assert not g.face_found
    assert g.landmarks.shape == (0, 3)
    assert g.transform is None


def test_frame_size_is_about_6kb(make_frame):
    assert 5_500 < len(encode_frame(make_frame())) < 6_500


@pytest.mark.parametrize(
    "corrupt, message",
    [
        (lambda d: d[:40], "shorter than"),
        (lambda d: d + b"\x00", "header describes"),
        (lambda d: bytes([9]) + d[1:], "unknown message type"),
        (lambda d: d[:1] + bytes([9]) + d[2:], "reload the phone page"),
    ],
)
def test_bad_messages_are_rejected(make_frame, corrupt, message):
    with pytest.raises(ProtocolError, match=message):
        decode_frame(corrupt(encode_frame(make_frame())))


def test_clock_preference(make_frame):
    f = make_frame(0, t_media_ms=500.0)
    assert (f.clock, f.timestamp_ms) == ("mediaTime", 500.0)
    f = make_frame(0, t_media_ms=500.0, t_capture_ms=480.0)
    assert (f.clock, f.timestamp_ms) == ("captureTime", 480.0)
    f = make_frame(0, t_media_ms=float("nan"))
    assert f.clock == "callback" and f.timestamp_ms == f.t_callback_ms


@pytest.mark.skipif(shutil.which("node") is None, reason="node not installed")
def test_phone_encoder_matches_server_decoder():
    out = subprocess.run(
        ["node", str(REPO / "tests" / "js_encode_frame.mjs")],
        capture_output=True, text=True, check=True, cwd=REPO,
    )
    f = decode_frame(bytes.fromhex(out.stdout))

    i = np.arange(478 * 3)
    expected = np.where(i % 3 == 2, -0.01 * (i % 7), (i % 100) / 100).astype(np.float32).reshape(478, 3)
    assert f.face_found and f.frame_index == 41 and f.presented_frames == 1234
    assert (f.width, f.height) == (720, 1280)
    assert f.t_callback_ms == 1000.25 and math.isnan(f.t_capture_ms)
    assert f.t_media_ms == 33366.667 and f.t_send_ms == 1012.5
    assert f.processing_ms == pytest.approx(11.75)
    np.testing.assert_array_equal(f.landmarks, expected)
    np.testing.assert_array_equal(f.transform, np.arange(16, dtype=np.float32) + 0.5)
    np.testing.assert_allclose(f.patch_rgb, [[180.25, 120.5, 100.125]])
    assert f.patch_clipped[0] == pytest.approx(0.01) and f.patch_count[0] == 5321
    assert f.clock == "mediaTime"
    assert protocol.VERSION == 3  # regions: tests/test_p2_step2.py; motion sensors: tests/test_motion.py
