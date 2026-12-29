"""Phase 2, steps 3 and 6: the pulse map maths recovers a KNOWN map from synthetic data.

All data comes from synthetic.region_colours: per-region colours with a
pulse map we chose (demo_pattern: forehead 1.0, cheeks 0.8, chin/jaw 0.6,
nose 0.4; delays 0 ms at the chin to 30 ms at the top), realistic noise for
300-1500 pixels per region, 8% exposure drift, 30 fps with ~1 ms jitter.
Strength 1.0 is a 0.4% pulse, so the true map in % is 0.4 * strength.
"""

import json
import time
from dataclasses import dataclass
from pathlib import Path

import numpy as np
import pytest
from scipy.stats import spearmanr

from pulsescape import mapimage
from pulsescape.regions import load_regions
from pulsescape.signal.maps import BEAT_SAMPLES, MAP_NEEDED_S, MIN_REFERENCE_SNR_DB, compute_map
from pulsescape.synthetic import demo_pattern, region_colours

REGIONS = load_regions()
R = len(REGIONS)
FPS = 30.0
PULSE_PCT = 0.4  # strength 1.0 = a 0.4% pulse
Y = np.array([r.centre[1] for r in REGIONS])
FOREHEAD = Y > 3.5


@dataclass
class Session:
    t_ms: np.ndarray
    rgb: np.ndarray
    count: np.ndarray
    usable: np.ndarray
    strength: np.ndarray  # true, relative to `pulse`
    delay_ms: np.ndarray  # true
    pixels: np.ndarray

    def args(self):
        return self.t_ms, self.rgb, self.count, self.usable


def session(seed, seconds=30.0, strength=None, delay=None, pixels=None, asymmetry=1.0, bob=0.0,
            warp_s=0.0, drift=0.08) -> Session:
    """A synthetic recording with a known pulse map.

    warp_s: makes the heart rate wobble (the beat's clock runs fast and slow
    over 20 s; 0.2 s = +-6% rate). bob: brightness bobbing at 50 BPM (head bob).
    """
    rng = np.random.default_rng(seed)
    n = int(round(seconds * FPS))
    t = np.sort(np.arange(n) * 1000 / FPS + rng.normal(0, 1.0, n))  # ~1 ms timestamp jitter
    s0, d0 = demo_pattern(REGIONS, asymmetry)
    strength = s0 if strength is None else np.asarray(strength, dtype=float)
    delay = d0 if delay is None else np.asarray(delay, dtype=float)
    pixels = rng.uniform(300, 1500, R) if pixels is None else np.broadcast_to(pixels, (R,)).astype(float)
    clock = t + warp_s * 1000 * np.sin(2 * np.pi * t / 20000) if warp_s else t
    rgb = region_colours(clock, rng, strength, delay, pixels, drift=drift, bob_bpm=50.0 if bob else None, bob=bob)
    return Session(t, rgb, np.tile(np.round(pixels), (n, 1)), np.ones(n, bool), strength, delay, pixels)


def field(result, key):
    return np.array([np.nan if r[key] is None else r[key] for r in result["regions"]], dtype=float)


# --- strength --------------------------------------------------------------------------

def test_known_strengths_are_recovered():
    """Achieved (4 seeds, 300-1500 px, 30 s): median relative error within +-2%, RMS ~8-9%,
    rank correlation ~0.94 (the pattern has only 4 distinct levels, so ties cap it)."""
    z_all = []
    for seed in range(4):
        s = session(seed)
        res = compute_map(*s.args(), REGIONS)
        assert res["status"] == "ok" and res["bpm"] == pytest.approx(72.0, abs=1.0)
        est, err = field(res, "strength"), field(res, "strength_err")
        truth = PULSE_PCT * s.strength
        rel = est / truth - 1
        assert abs(np.median(rel)) < 0.03
        assert np.sqrt(np.mean(rel**2)) < 0.15
        assert spearmanr(est, truth).statistic > 0.9
        z_all += list((est - truth) / err)
    # The stated uncertainties are honest: errors divided by them scatter with spread ~1.
    assert 0.8 < np.std(z_all) < 1.25 and abs(np.mean(z_all)) < 0.25


def test_zero_strength_regions_stay_near_zero_and_low_confidence():
    s0, _ = demo_pattern(REGIONS)
    dead = np.arange(0, R, 9)  # 10 regions with no pulse at all, spread over the face
    for seed in range(5):
        strength = s0.copy()
        strength[dead] = 0.0
        res = compute_map(*session(10 + seed, strength=strength).args(), REGIONS)
        for k in dead:
            r = res["regions"][k]
            assert r["strength"] < 3 * r["strength_err"] and r["strength"] < 0.1  # % of brightness
            assert r["confidence"] < 0.5 and r["beat"] is None
            assert "doesn't follow the heartbeat" in r["reasons"]


def test_pure_noise_gives_no_heartbeat_and_no_map():
    snrs = []
    for seed in range(20):
        seconds = 20.5 if seed % 2 else 30.0
        res = compute_map(*session(100 + seed, seconds=seconds, strength=np.zeros(R)).args(), REGIONS)
        snrs.append(res["reference_snr_db"])
        assert res["status"] == "ok" and res["bpm"] is None  # no fake heart rate
        assert all(r["strength"] is None and r["confidence"] == 0.0 for r in res["regions"])
        assert all("no heartbeat found" in r["reasons"] for r in res["regions"])
        assert res["symmetry"]["index"] is None
    assert max(snrs) < MIN_REFERENCE_SNR_DB - 1.0  # a margin below the threshold (measured max ~0 dB)


def test_brightness_drift_and_head_bob_create_no_strength():
    # Only brightness changes, 12x bigger than a pulse: no heartbeat at all.
    res = compute_map(*session(30, strength=np.zeros(R), bob=0.05, drift=0.15).args(), REGIONS)
    assert res["bpm"] is None
    # With a real pulse map: the bob changes nothing, and a dead region stays dead.
    strength, _ = demo_pattern(REGIONS)
    strength[7] = 0.0
    clean = compute_map(*session(31, strength=strength).args(), REGIONS)
    bobbing = compute_map(*session(31, strength=strength, bob=0.05).args(), REGIONS)
    a, b = field(clean, "strength"), field(bobbing, "strength")
    assert np.max(np.abs(a - b)) < 0.01  # same noise, same map: bob adds < 0.01% anywhere
    r = bobbing["regions"][7]
    assert r["strength"] < 3 * r["strength_err"] and r["confidence"] < 0.5


def test_drifting_heart_rate_still_gives_the_map():
    """The heart rate wobbling +-6% (72 +- 4.5 BPM) over 20 s: the lock-in follows it."""
    for seed in range(2):
        s = session(40 + seed, warp_s=0.2)
        res = compute_map(*s.args(), REGIONS)
        assert res["bpm"] is not None
        rel = field(res, "strength") / (PULSE_PCT * s.strength) - 1
        assert abs(np.median(rel)) < 0.05 and np.sqrt(np.mean(rel**2)) < 0.15


# --- delay -----------------------------------------------------------------------------

def test_delays_recovered_for_strong_regions():
    """Achieved: about +-10 ms RMS per region (300-1500 px, 30 s at 72 BPM; 33 ms
    between frames), matching the stated uncertainties. The 0-30 ms gradient shows
    as a trend across the face, not region by region."""
    errors, z, trues = [], [], []
    for seed in range(4):
        s = session(50 + seed)
        res = compute_map(*s.args(), REGIONS)
        strong = s.strength >= 0.8
        est, err = field(res, "delay_ms")[strong], field(res, "delay_err_ms")[strong]
        true = s.delay_ms[strong]
        assert np.isfinite(est).all()
        # Delays are relative to the whole face, which pulses at about the
        # average delay of all its regions, weighted by pixels and strength.
        offset = np.median(est - true)
        assert offset == pytest.approx(-np.average(s.delay_ms, weights=s.pixels * s.strength), abs=4.0)
        errors += list(est - true - offset)
        z += list((est - true - offset) / err)
        trues += list(true)
    rms = np.sqrt(np.mean(np.square(errors)))
    assert rms < 15.0
    assert 0.7 < np.std(z) < 1.4
    # Per region the true delays of strong regions span only ~20 ms against
    # ~10 ms noise; over 4 sessions the gradient itself comes out right.
    trues = np.array(trues)
    slope = np.polyfit(trues, trues + np.array(errors), 1)[0]
    assert 0.75 < slope < 1.25


def test_a_later_half_of_the_face_shows_as_later():
    delay = np.where(Y > 0, 100.0, 0.0)  # top half pulses 100 ms after the bottom half
    s = session(60, strength=np.ones(R), delay=delay, pixels=1500)
    res = compute_map(*s.args(), REGIONS)
    d = field(res, "delay_ms")
    assert np.median(d[Y > 0]) - np.median(d[Y <= 0]) == pytest.approx(100.0, abs=8.0)  # positive = later


# --- averaged heartbeat ----------------------------------------------------------------

def test_average_beat_has_the_right_size_shape_and_orientation():
    s = session(70, pixels=1500)
    res = compute_map(*s.args(), REGIONS)
    beats = [np.array(r["beat"]) for r in res["regions"] if r["beat"] is not None]
    assert len(beats) > 0.9 * R and all(len(b) == BEAT_SAMPLES for b in beats)
    k = np.arange(BEAT_SAMPLES)
    for r in res["regions"]:
        if r["beat"] is None:
            continue
        b = np.array(r["beat"])
        fundamental = 2 * abs(np.sum(b * np.exp(-2j * np.pi * k / BEAT_SAMPLES))) / BEAT_SAMPLES
        assert fundamental == pytest.approx(r["strength"], rel=0.2)  # same size as the strength
    # Shape: the synthetic pulse is sin + 0.35 sin(2x + 0.6), and it BRIGHTENS
    # the skin; the map's beat is "more blood = up" = darker, peak at point 0.
    mean_beat = np.mean(beats, axis=0)
    phase = np.linspace(0, 2 * np.pi, 2000, endpoint=False)
    templates = {}
    for name, sign in (("darker = up", -1), ("brighter = up", 1)):
        wave = sign * (np.sin(phase) + 0.35 * np.sin(2 * phase + 0.6))
        start = np.argmax(wave)
        templates[name] = np.interp((phase[start] + 2 * np.pi * k / BEAT_SAMPLES) % (2 * np.pi), phase, wave)
    corr = {n: np.corrcoef(mean_beat, tpl)[0, 1] for n, tpl in templates.items()}
    assert corr["darker = up"] > 0.95 and corr["darker = up"] > corr["brighter = up"] + 0.02
    assert np.argmax(mean_beat) in (0, 1, BEAT_SAMPLES - 1)


# --- symmetry --------------------------------------------------------------------------

def test_asymmetry_is_flagged():
    for seed in range(3):
        res = compute_map(*session(80 + seed, asymmetry=0.7).args(), REGIONS)
        sym = res["symmetry"]
        assert sym["significant"] and sym["index"] == pytest.approx((0.7 - 1) / 1.7, abs=0.04)
        flagged = [p for p in sym["pairs"] if p["significant"]]
        assert len(flagged) >= 10 and all(p["ratio"] < 1 for p in flagged)
        ratios = [p["ratio"] for p in sym["pairs"] if p["ratio"] is not None]
        assert np.median(ratios) == pytest.approx(0.7, abs=0.07)


def test_symmetric_faces_are_rarely_flagged():
    """False positives over 20 symmetric sessions. Expected by the 3-sigma rule:
    ~0.1 chance pairs per map; measured 3 pairs in 30 maps while tuning."""
    pairs_flagged, index_flagged = 0, 0
    for seed in range(20):
        sym = compute_map(*session(400 + seed).args(), REGIONS)["symmetry"]
        pairs_flagged += sum(p["significant"] for p in sym["pairs"])
        index_flagged += sym["significant"]
        assert abs(sym["index"]) < 4 * sym["index_err"]
    assert index_flagged == 0
    assert pairs_flagged <= 6  # of 20 x 42 = 840 pair tests


def test_a_covered_cheek_counts_as_asymmetry():
    strength, _ = demo_pattern(REGIONS)
    cheek = next(k for k, r in enumerate(REGIONS) if r.side == "left" and abs(r.centre[1]) < 1.5
                 and r.centre[0] > 3)
    strength[cheek] = 0.0  # a hand over it: no pulse there at all
    res = compute_map(*session(90, strength=strength, pixels=800).args(), REGIONS)
    pair = next(p for p in res["symmetry"]["pairs"] if p["left"] == REGIONS[cheek].id)
    assert pair["significant"] and pair["ratio"] < 0.3


# --- contract, warm-up, robustness, speed ----------------------------------------------

REGION_KEYS = {"id", "strength", "strength_err", "delay_ms", "delay_err_ms", "correlation", "confidence",
               "reasons", "pixels", "beat", "weak"}
TOP_KEYS = {"status", "seconds", "needed", "window_s", "bpm", "reference_snr_db", "reference_regions", "beat_samples", "regions",
            "symmetry"}


def check_contract(res):
    json.dumps(res, allow_nan=False)  # strictly JSON: no NaN anywhere
    assert set(res) == TOP_KEYS and res["beat_samples"] == BEAT_SAMPLES
    assert [r["id"] for r in res["regions"]] == [r.id for r in REGIONS]
    for r in res["regions"]:
        assert set(r) == REGION_KEYS and 0.0 <= r["confidence"] <= 1.0 and isinstance(r["reasons"], list)
        assert r["beat"] is None or len(r["beat"]) == BEAT_SAMPLES
        assert isinstance(r["weak"], bool)
    sym = res["symmetry"]
    assert set(sym) == {"pairs", "index", "index_err", "significant"}
    assert [p["right"] for p in sym["pairs"]] == [f"R{k:02d}" for k in range(1, R // 2 + 1)]
    assert all(p["left"] == "L" + p["right"][1:] for p in sym["pairs"])


def test_result_follows_the_contract_in_every_state():
    s = session(100)
    n = len(s.t_ms)
    full = compute_map(*s.args(), REGIONS, clipped=np.zeros((n, R)), facing=np.ones((n, R)) * 0.9,
                       motion=np.full(n, 0.3))
    check_contract(full)
    assert full["status"] == "ok" and full["window_s"] == 30.0 and full["needed"] == MAP_NEEDED_S
    check_contract(compute_map(*session(101, strength=np.zeros(R)).args(), REGIONS))  # no heartbeat
    check_contract(compute_map(*session(102, seconds=5).args(), REGIONS))  # warming up
    empty = compute_map(np.zeros(0), np.zeros((0, R, 3)), np.zeros((0, R)), np.zeros(0, bool), REGIONS)
    check_contract(empty)
    assert empty["status"] == "warming_up" and empty["seconds"] == 0.0


def test_warming_up_until_20_seconds():
    early = compute_map(*session(110, seconds=19.0).args(), REGIONS)
    assert early["status"] == "warming_up" and 18 < early["seconds"] < 20 and early["needed"] == 20.0
    assert early["bpm"] is None and all(r["strength"] is None for r in early["regions"])
    assert compute_map(*session(110, seconds=21.0).args(), REGIONS)["status"] == "ok"


def test_only_the_newest_window_counts():
    """60 s of data: the forehead stops pulsing after 30 s; the map shows the newest 30 s."""
    s = session(120, seconds=60.0)
    late = session(121, seconds=60.0, strength=np.where(FOREHEAD, 0.0, demo_pattern(REGIONS)[0]))
    half = len(s.t_ms) // 2
    rgb = np.concatenate([s.rgb[:half], late.rgb[half:]])
    res = compute_map(s.t_ms, rgb, s.count, s.usable, REGIONS)
    assert 28 < res["seconds"] <= 30.0
    assert np.nanmax(field(res, "strength")[FOREHEAD]) < 0.12


def test_gaps_and_bad_frames_are_survived():
    s = session(130)
    usable = s.usable.copy()
    usable[300:360] = False  # 2 s with no face
    rgb = s.rgb.copy()
    rgb[500, 3] = np.nan  # a broken frame...
    rgb[600, 5] = 0.0  # ...and one with a region gone black
    keep = np.ones(len(s.t_ms), bool)
    keep[700:715] = False  # half a second of frames never arrived
    res = compute_map(s.t_ms[keep], rgb[keep], s.count[keep], usable[keep], REGIONS)
    check_contract(res)
    rel = field(res, "strength") / (PULSE_PCT * s.strength) - 1
    assert res["status"] == "ok" and np.sqrt(np.mean(rel**2)) < 0.2


def test_compute_time_for_30_s_and_84_regions():
    """The live server calls compute_map about once a second (measured ~20 ms on the dev PC)."""
    s = session(140)
    compute_map(*s.args(), REGIONS)  # warm up imports and caches
    times = []
    for _ in range(5):
        t0 = time.perf_counter()
        compute_map(*s.args(), REGIONS)
        times.append(time.perf_counter() - t0)
    print(f"compute_map 30 s x {R} regions: median {1000 * np.median(times):.0f} ms")
    assert np.median(times) < 0.3


# --- the PNG ---------------------------------------------------------------------------

def test_map_png_renders_every_view(tmp_path):
    from pulsescape.baseline import compare

    res = compute_map(*session(150).args(), REGIONS)
    cmp_ = compare(res, res)
    for view in mapimage.VIEWS:
        out = mapimage.render_map_png(res, tmp_path / f"{view}.png", view, compare=cmp_)
        data = Path(out).read_bytes()
        assert data[:8] == b"\x89PNG\r\n\x1a\n" and len(data) > 2000
    warming = compute_map(*session(151, seconds=5).args(), REGIONS)
    mapimage.render_map_png(warming, tmp_path / "warming.png")
    with pytest.raises(ValueError):
        mapimage.render_map_png(res, tmp_path / "x.png", "rainbow")
