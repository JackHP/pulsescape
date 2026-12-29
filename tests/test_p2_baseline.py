"""Phase 2, step 7: save a map as a baseline, compare later maps with it."""

import json

import numpy as np
import pytest

from pulsescape import baseline, config
from pulsescape.signal.maps import compute_map
from pulsescape.synthetic import demo_pattern
from tests.test_p2_maps import FOREHEAD, REGIONS, R, session


@pytest.fixture(autouse=True)
def baselines_dir(tmp_path, monkeypatch):
    """Every test saves into its own temporary folder, never baselines/."""
    root = tmp_path / "baselines"
    monkeypatch.setattr(config, "BASELINES_DIR", root)
    return root


@pytest.fixture(scope="module")
def maps():
    """Maps of the same face (demo pattern, 800 px per region, like a real face's ~550-880)."""
    s0, _ = demo_pattern(REGIONS)
    weaker = s0 * np.where(FOREHEAD, 0.7, 1.0)
    return {
        "base": [compute_map(*session(500 + k, pixels=800).args(), REGIONS) for k in range(4)],
        "again": [compute_map(*session(600 + k, pixels=800).args(), REGIONS) for k in range(4)],
        "weaker": [compute_map(*session(700 + k, pixels=800, strength=weaker).args(), REGIONS) for k in range(4)],
    }


def test_save_list_load_round_trip(maps, baselines_dir):
    live = dict(maps["base"][0], type="map", landmarks=[[0.5, 0.5, 0.0]] * 478, baseline=None)
    path = baseline.save_baseline(live, "morning 1", {"recording": "2026-01-02_21-56-33"})
    assert path.parent == baselines_dir and path.name == "morning 1.json"
    text = path.read_text(encoding="utf-8")
    json.loads(text)  # strict JSON
    assert "NaN" not in text and "landmarks" not in text  # the face shape isn't kept
    loaded = baseline.load_baseline("morning 1")
    assert loaded["map"]["regions"] == maps["base"][0]["regions"]
    assert loaded["meta"] == {"recording": "2026-01-02_21-56-33"} and loaded["saved_at"]
    baseline.save_baseline(maps["base"][1], "evening")
    (baselines_dir / "broken.json").write_text("{not json", encoding="utf-8")
    items = baseline.list_baselines()
    assert {i["name"] for i in items} == {"morning 1", "evening"}  # the broken file is skipped
    assert items[0]["saved_at"] >= items[1]["saved_at"]  # newest first
    assert all(i["confident_regions"] > 70 and i["bpm"] for i in items)
    json.dumps(items, allow_nan=False)
    with pytest.raises(FileNotFoundError):
        baseline.load_baseline("never saved")


@pytest.mark.parametrize("name", ["", " x", "x ", "x.", "../escape", "a/b", "a\\b", "C:x", "CON", "nul.txt",
                                  "x" * 61, ".hidden", "tab\tname"])
def test_unsafe_names_are_refused(maps, name):
    with pytest.raises(ValueError):
        baseline.save_baseline(maps["base"][0], name)
    with pytest.raises(ValueError):
        baseline.load_baseline(name)


def test_maps_without_a_heartbeat_are_not_saved():
    warming = compute_map(*session(800, seconds=5).args(), REGIONS)
    noise = compute_map(*session(801, strength=np.zeros(R)).args(), REGIONS)
    for m in (warming, noise):
        with pytest.raises(ValueError):
            baseline.save_baseline(m, "empty")
    assert baseline.list_baselines() == []


def test_same_face_new_noise_shows_no_significant_change(maps):
    """3-sigma rule: ~0.2-0.5 chance flags per comparison of ~84 regions (measured 4 in 8)."""
    flagged = []
    for now, then in zip(maps["again"], maps["base"]):
        result = baseline.compare(now, {"map": then})
        json.dumps(result, allow_nan=False)
        flagged.append(sum(r["significant"] for r in result["regions"]))
        changes = [r["change"] for r in result["regions"] if r["change"] is not None]
        assert len(changes) > 75 and abs(np.median(changes)) < 0.05
        errs = np.array([r["change_err"] for r in result["regions"] if r["change_err"] is not None])
        assert np.std(np.array(changes) / errs) < 1.4  # the uncertainties cover the real scatter
        if flagged[-1] == 0:
            assert result["summary"].startswith("No change beyond the measurement noise")
    assert max(flagged) <= 2 and sum(flagged) <= 3


def test_a_30_percent_weaker_forehead_is_detected(maps):
    """Achieved at 800 px per region, 30 s each: most forehead regions flagged (each
    region's change is measured to about +-11%), the rest of the face not."""
    found, elsewhere, forehead_change = [], [], []
    for now, then in zip(maps["weaker"], maps["base"]):
        result = baseline.compare(now, baseline.load_baseline(baseline.save_baseline(then, "b").stem))
        sig = np.array([r["significant"] for r in result["regions"]])
        change = np.array([np.nan if r["change"] is None else r["change"] for r in result["regions"]])
        found.append(sig[FOREHEAD].mean())
        elsewhere.append(sig[~FOREHEAD].sum())
        forehead_change += list(change[FOREHEAD])
        assert all(r["change"] < 0 for r, f in zip(result["regions"], FOREHEAD) if f and r["significant"])
        assert "weaker" in result["summary"] and "not a diagnosis" in result["summary"]
    assert np.mean(found) > 0.6 and min(found) > 0.4
    assert sum(elsewhere) <= 2
    assert np.nanmedian(forehead_change) == pytest.approx(-0.3, abs=0.06)


def test_regions_without_confidence_are_not_compared(maps):
    now = json.loads(json.dumps(maps["again"][0]))
    now["regions"][0].update(confidence=0.2, strength=0.01)
    now["regions"][1].update(strength=None, strength_err=None)
    result = baseline.compare(now, maps["base"][0])  # a bare map works as a baseline too
    for r in result["regions"][:2]:
        assert r["change"] is None and r["change_err"] is None and not r["significant"]
    nothing = baseline.compare(now, {"map": {"regions": []}})
    assert nothing["summary"].startswith("No regions to compare")
