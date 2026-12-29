"""The simulator on a real recorded face (--face) and with a bigger timing sweep (--sweep-ms)."""

import asyncio
import dataclasses
import json

import numpy as np
import pytest

from pulsescape import simulate
from pulsescape.protocol import decode_frame
from pulsescape.regions import label_image, load_regions
from pulsescape.simulate import canonical_landmarks, recorded_face, simulated_face
from tests.simphone import write_paced_recording

REGIONS = load_regions()


def test_sweep_sets_the_timing_gradient_and_nothing_else():
    plain, swept = simulated_face(), simulated_face(sweep_ms=200)
    assert plain.delay_ms.min() == 0 and plain.delay_ms.max() == pytest.approx(30)
    assert swept.delay_ms.min() == 0 and swept.delay_ms.max() == pytest.approx(200)
    np.testing.assert_allclose(swept.delay_ms, plain.delay_ms * 200 / 30)  # same shape, bigger
    np.testing.assert_array_equal(swept.strength, plain.strength)
    with pytest.raises(ValueError):
        simulated_face(sweep_ms=900)  # more than half a beat: "later" would look "earlier"


def test_a_recorded_face_is_played_forwards_then_backwards():
    name = write_paced_recording(2)  # 60 frames of a (canonical, swaying) face
    faces, width, height = recorded_face(name)
    assert faces.shape == (60, 478, 3) and (width, height) == (720, 1280)
    face = simulated_face(face_from=name)
    np.testing.assert_array_equal(face.face_frames, faces)
    numbered = dataclasses.replace(face, face_frames=np.arange(60.0)[:, None, None] * np.ones((60, 478, 3)))
    order = [int(numbered.landmarks_at(i)[0, 0]) for i in range(130)]
    assert order[:60] == list(range(60))
    assert order[60:118] == list(range(58, 0, -1))  # back again, without repeating the ends
    assert order[118:120] == [0, 1]  # and round again: the face never jumps
    # Region sizes (so the simulated noise) come from this face's typical pose.
    labels = label_image(np.median(faces, axis=0), REGIONS, width, height)
    np.testing.assert_array_equal(face.region_pixels, np.bincount(labels[labels >= 0], minlength=len(REGIONS)))


def test_simulator_sends_the_recorded_face_unchanged(monkeypatch, capsys):
    import websockets

    name = write_paced_recording(1)
    faces, _, _ = recorded_face(name)
    sent = []

    class FakeSocket:
        async def send(self, message):
            sent.append(message)

        async def _replies(self):
            yield json.dumps({"type": "welcome", "recording": "fake"})
            await asyncio.Event().wait()

        def __aiter__(self):
            return self._replies()

    class FakeConnect:
        def __init__(self, *args, **kwargs):
            pass

        async def __aenter__(self):
            return FakeSocket()

        async def __aexit__(self, *exc):
            return False

    monkeypatch.setattr(websockets, "connect", FakeConnect)
    monkeypatch.setattr(simulate, "load_cert_info", lambda: {"ca_root": "unused"})
    monkeypatch.setattr(simulate.ssl, "create_default_context", lambda **kwargs: None)
    asyncio.run(simulate.run(seconds=0.5, face_from=name, sweep_ms=200))

    hello = json.loads(sent[0])
    assert hello["simulated_face"] == name and hello["simulated_sweep_ms"] == 200
    frames = [decode_frame(m) for m in sent if isinstance(m, bytes)]
    assert len(frames) == 15
    for i, f in enumerate(frames):
        np.testing.assert_array_equal(f.landmarks, faces[i])  # no extra sway on a real face
    out = capsys.readouterr().out
    assert "forehead top 200 ms later than the chin" in out and f"yours, moving as in {name}" in out


def test_the_canonical_face_still_sways():
    face = simulated_face()
    assert face.landmarks_at(5) is None
    lm = canonical_landmarks()
    f = simulate.fake_frame(10, 0.0, 0.0, np.ones((3, 3)), lm)
    assert not np.allclose(f.landmarks, lm)
    still = simulate.fake_frame(10, 0.0, 0.0, np.ones((3, 3)), lm, sway=False)
    np.testing.assert_array_equal(still.landmarks, lm.astype(np.float32))


def test_cli_passes_face_and_sweep(monkeypatch):
    from pulsescape.__main__ import main

    seen = {}

    async def fake_run(**kwargs):
        seen.update(kwargs)
        return ""

    monkeypatch.setattr("pulsescape.simulate.run", fake_run)
    main(["simulate", "--face", "2026-01-01_00-00-00", "--sweep-ms", "200", "--seconds", "1"])
    assert seen["face_from"] == "2026-01-01_00-00-00" and seen["sweep_ms"] == 200.0
    main(["simulate", "--seconds", "1"])
    assert seen["face_from"] is None and seen["sweep_ms"] is None
