"""The browser-side pulse maths (web/engine/) against the Python it was ported from: the 10 s reading.

The phone-only version runs pulsescape/signal's steps in JavaScript. These tests hand the SAME
made-up numbers to both and demand the same answers: the filter, the even time grid, the POS
projection, the spectrum's peak and noise figure, and the whole 10 s reading with every reason
it can refuse a rate. (The tracker and the believability check have their own files.)
"""

import json
import shutil
import subprocess
from pathlib import Path

import numpy as np
import pytest

from pulsescape import engine_table
from pulsescape.pipeline import Snapshot, compute
from pulsescape.signal.filters import bandpass
from pulsescape.signal.heart_rate import peak_and_snr
from pulsescape.signal.methods import pos
from pulsescape.signal.resample import resample_uniform
from pulsescape.synthetic import skin_colour

REPO = Path(__file__).resolve().parent.parent
needs_node = pytest.mark.skipif(shutil.which("node") is None, reason="node not installed")
IDS = ["forehead", "cheek_right", "cheek_left"]


def plain(a):
    """An array as nested lists, NaN as null (JSON has no NaN)."""
    a = np.asarray(a, np.float64)
    return np.where(np.isfinite(a), a, None).tolist() if a.dtype != object else a.tolist()


def patches(t, rng, **kw):
    """(N, 3 patches, 3) colours and (N, 3) pixel counts: one made-up face."""
    rgb = np.stack([skin_colour(t, rng, **kw) for _ in IDS], axis=1)
    return rgb, np.tile([5000.0, 4000.0, 4200.0], (len(t), 1))


def snapshots():
    """Named cases for the whole 10 s reading: (t_ms, rgb, count, usable)."""
    rng = np.random.default_rng(7)
    fps = 30
    out = {}

    def even(seconds):
        return np.arange(int(seconds * fps)) * 1000.0 / fps

    t = even(20) + rng.normal(0, 1.0, 20 * fps)  # a millisecond or so of jitter
    t.sort()
    rgb, count = patches(t, rng, bpm=72)
    out["clear"] = (t, rgb, count, np.ones(len(t), bool))

    t = even(8)
    rgb, count = patches(t, rng, bpm=72)
    out["warming up"] = (t, rgb, count, np.ones(len(t), bool))

    t = even(20)
    rgb, count = patches(t, rng, bpm=66)
    rgb[450:] *= 1.04  # the light steps up by 4% in the newest 10 s
    out["jump"] = (t, rgb, count, np.ones(len(t), bool))

    rgb, count = patches(t, rng, bpm=66)
    rgb[500:, 1] *= 1.06  # one patch only
    out["patch jump"] = (t, rgb, count, np.ones(len(t), bool))

    keep = np.ones(len(t), bool)
    keep[400:450] = False  # 1.7 s of frames never arrived
    rgb, count = patches(t[keep], rng, bpm=80)
    out["gaps"] = (t[keep], rgb, count, np.ones(keep.sum(), bool))

    rgb, count = patches(t, rng, bpm=80)
    usable = np.ones(len(t), bool)
    usable[-45:] = False  # the face left 1.5 s ago
    rgb[~usable] = np.nan
    count[~usable] = 0
    out["face lost"] = (t, rgb, count, usable)

    rgb = np.tile(np.array([180.0, 130.0, 110.0]), (len(t), 3, 1))  # perfectly still colours
    out["no signal"] = (t, rgb, np.tile([5000.0, 4000.0, 4200.0], (len(t), 1)), np.ones(len(t), bool))

    rgb, count = patches(t, rng, bpm=110, noise=0.6, pulse=0.002)
    usable = rng.random(len(t)) > 0.05  # a face missing in one frame in twenty
    rgb[~usable] = np.nan
    count[~usable] = 0
    out["weak, frames without a face"] = (t, rgb, count, usable)
    return out


@pytest.fixture(scope="module")
def both(tmp_path_factory):
    """The same inputs through Python and through Node: (inputs, python answers, javascript answers)."""
    rng = np.random.default_rng(3)
    cases = {"bandpass": [], "resample": [], "pos": [], "peaks": [], "compute": []}
    py = {"bandpass": [], "resample": [], "pos": [], "peaks": [], "compute": []}
    for n in (1, 2, 5, 21, 22, 23, 300, 600):
        for low, high in ((0.7, 4.0), (0.7, 6.5)):
            x = rng.normal(0, 1, n) + 0.3 * np.arange(n)
            cases["bandpass"].append({"x": x.tolist(), "fs": 30, "low": low, "high": high})
            py["bandpass"].append(bandpass(x, 30.0, low, high))
    for name, t in (("jitter", np.sort(np.arange(200) * 33.3 + rng.normal(0, 2, 200))),
                    ("gap and repeats", np.r_[np.arange(60) * 33.0, [59 * 33.0, 59 * 33.0], 3000 + np.arange(60) * 34.0]),
                    ("out of order", np.r_[np.arange(50) * 33.0, 800.0, 1700 + np.arange(20) * 33.0])):
        values = rng.normal(100, 5, (len(t), 4))
        cases["resample"].append({"t_ms": t.tolist(), "values": values.tolist(), "c": 4, "fs": 30})
        py["resample"].append(resample_uniform(t, values, 30.0))
    for n in (10, 48, 49, 300):
        rgb = skin_colour(np.arange(n) * 1000 / 30, rng, bpm=75)
        cases["pos"].append({"rgb": rgb.tolist(), "fs": 30})
        py["pos"].append(pos(rgb, 30.0))
        x = rng.normal(0, 1, n) + np.sin(2 * np.pi * 1.3 * np.arange(n) / 30)
        cases["peaks"].append({"x": x.tolist(), "fs": 30})
        py["peaks"].append(peak_and_snr(x, 30.0))
    names = []
    for name, (t, rgb, count, usable) in snapshots().items():
        names.append(name)
        cases["compute"].append({"t_ms": t.tolist(), "rgb": plain(rgb), "count": count.tolist(), "usable": usable.astype(int).tolist(), "p": 3})
        py["compute"].append(compute(Snapshot(IDS, t, rgb, count, usable)))
    path = tmp_path_factory.mktemp("engine") / "window.json"
    path.write_text(json.dumps(cases), encoding="utf-8")
    if shutil.which("node") is None:
        pytest.skip("node not installed")
    out = subprocess.run(["node", str(REPO / "tests" / "js_engine_window.mjs"), str(path)], capture_output=True, text=True,
                         check=True, cwd=REPO, encoding="utf-8")
    return names, py, json.loads(out.stdout)


def close(a, b, tolerance):
    a = np.array([np.nan if v is None else v for v in np.ravel(np.asarray(a, object))], float)
    b = np.asarray(b, float).ravel()
    assert a.shape == b.shape
    assert np.array_equal(np.isfinite(a), np.isfinite(b))
    scale = max(1.0, float(np.nanmax(np.abs(b))) if np.isfinite(b).any() else 1.0)
    assert np.nanmax(np.abs(a - b), initial=0.0) <= tolerance * scale


def test_the_filter_table_is_up_to_date():
    # web/engine/filter_table.js is written by pulsescape/engine_table.py from scipy's design.
    assert engine_table.TABLE_FILE.read_text(encoding="utf-8") == engine_table.filter_table_js(), \
        "run: .venv/Scripts/python.exe -m pulsescape.engine_table"


@needs_node
def test_the_band_pass_filter_gives_what_scipy_gives(both):
    _, py, js = both
    assert len(js["bandpass"]) == 16
    for mine, theirs in zip(js["bandpass"], py["bandpass"]):
        close(mine, theirs, 1e-9)  # every length, also ones too short to pad fully, both bands


@needs_node
def test_the_even_time_grid_is_the_same(both):
    _, py, js = both
    for mine, (t, out, valid) in zip(js["resample"], py["resample"]):
        close(mine["t"], t, 1e-12)
        close(mine["out"], out, 1e-12)
        assert mine["valid"] == valid.astype(int).tolist()  # which grid points sit in a gap


@needs_node
def test_the_pulse_projection_and_the_peak_are_the_same(both):
    _, py, js = both
    for mine, theirs in zip(js["pos"], py["pos"]):
        close(mine, theirs, 1e-12)
    for (bpm, snr), (py_bpm, py_snr) in zip(js["peaks"], py["peaks"]):
        assert bpm == pytest.approx(py_bpm, abs=1e-9)
        if np.isfinite(py_snr):
            assert snr == pytest.approx(py_snr, abs=1e-8)
        else:
            assert snr is None  # no noise at all (a stretch too short to have any): JSON has no "infinite"


@needs_node
def test_the_ten_second_reading_says_the_same_in_every_case(both):
    names, py, js = both
    seen = {}
    for name, mine, theirs in zip(names, js["compute"], py["compute"]):
        assert mine["status"] == theirs["status"], name
        assert mine["seconds"] == theirs["seconds"], name
        if theirs["status"] == "warming_up":
            assert mine["needed"] == theirs["needed"]
            seen[name] = "warming_up"
            continue
        assert (mine["valid"], mine["problem"], mine["face_lost_s"]) == (theirs["valid"], theirs["problem"], theirs["face_lost_s"]), name
        assert mine["series"]["face"]["bpm"] == theirs["series"]["face"]["bpm"], name  # (rounded to 0.1, as sent to the pages)
        assert mine["series"]["face"]["snr_db"] == theirs["series"]["face"]["snr_db"], name
        # The wave the phone draws is the one the viewer draws (percent of the skin's brightness,
        # rounded to 4 places on both sides, so one place of rounding apart at most).
        assert len(mine["series"]["face"]["wave"]) == len(theirs["series"]["face"]["wave"]), name
        close(np.array(mine["series"]["face"]["wave"]), np.array(theirs["series"]["face"]["wave"]), 2e-4)
        seen[name] = theirs["problem"] or "ok"
    # The cases really are what they are named after (so every refusal is covered).
    assert seen == {"clear": "ok", "warming up": "warming_up", "jump": "jump", "patch jump": "jump", "gaps": "gaps",
                    "face lost": "face_lost", "no signal": "no_signal", "weak, frames without a face": seen["weak, frames without a face"]}
    assert py["compute"][0]["series"]["face"]["bpm"] == pytest.approx(72, abs=1.5)
