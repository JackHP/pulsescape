"""Make the viewer's demo pulse map: web/viewer/fixtures/map-demo.json.

A "map" message shaped exactly like the live one (docs/phase2-contracts.md,
sections 3 and 5), made up from the known synthetic pattern instead of
measured: `demo_pattern(load_regions(), asymmetry=0.8)`, i.e. the subject's
left side pulses at 0.8x the right, plus a made-up timing gradient (later
towards the top of the face). Errors, confidences and beats are plausible
inventions, and a few regions are made low-confidence on purpose, so every
part of the viewer has something to show without the server's map maths.

Open it with  https://localhost:8443/viewer/?fixture=1
Remake it with  .venv\\Scripts\\python.exe tests\\make_map_fixture.py
"""

from __future__ import annotations

import json
import math
import sys
from pathlib import Path

import numpy as np

REPO = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(REPO))

from pulsescape.facemesh import load_canonical_face  # noqa: E402
from pulsescape.regions import REGIONS_FILE, load_regions  # noqa: E402
from pulsescape.synthetic import demo_pattern  # noqa: E402

OUT = REPO / "web" / "viewer" / "fixtures" / "map-demo.json"

BPM = 72.0
PULSE_PCT = 0.4  # strength 1.0 in the pattern = a 0.4% pulse (synthetic.py's default)
PX_PER_CM2 = 290.0  # ~550-880 px per region, as measured on a real face
BEAT_SAMPLES = 32


def wave(theta):
    """The synthetic pulse shape (synthetic.py): a beat plus its harmonic."""
    return np.sin(theta) + 0.35 * np.sin(2 * theta + 0.6)


def portrait_landmarks(face, features, yaw_deg=8.0, roll_deg=5.0):
    """478 landmarks as MediaPipe gives them for a front-camera portrait frame (720x1280).

    x, y in 0..1 of the frame (not mirrored: the subject's left is on the
    image's right); z depth in the same units as x, smaller = closer.
    The head is turned a little, so the viewer's shape fitting has work to do.
    """
    v = face.vertices.astype(float)
    yaw, roll = math.radians(yaw_deg), math.radians(roll_deg)
    x, y, z = v[:, 0], v[:, 1], v[:, 2]
    x, z = x * math.cos(yaw) + z * math.sin(yaw), -x * math.sin(yaw) + z * math.cos(yaw)
    x, y = x * math.cos(roll) - y * math.sin(roll), x * math.sin(roll) + y * math.cos(roll)
    w, h, px_per_cm = 720.0, 1280.0, 30.0
    pts = np.column_stack([(360 + px_per_cm * x) / w, (576 - px_per_cm * y) / h, -px_per_cm * z / w])
    irises = []
    for eye in ("eye_right", "eye_left"):  # 468-472 right iris, 473-477 left iris
        c = pts[features[eye]].mean(axis=0)
        irises += [c, c + [0.012, 0, 0], c + [0, 0.007, 0], c - [0.012, 0, 0], c - [0, 0.007, 0]]
    return np.vstack([pts, irises])


def r(x, digits=4):
    return None if x is None else round(float(x), digits)


def main() -> None:
    regions = load_regions()
    features = json.loads(REGIONS_FILE.read_text(encoding="utf-8"))["features"]
    rng = np.random.default_rng(7)
    rel, delay = demo_pattern(regions, asymmetry=0.8)
    base_rel, _ = demo_pattern(regions, asymmetry=1.0)

    strength = rel * PULSE_PCT * (1 + rng.normal(0, 0.03, len(regions)))
    pixels = np.array([reg.area_cm2 for reg in regions]) * PX_PER_CM2
    strength_err = 0.025 * np.sqrt(800 / pixels)
    delay = delay - np.average(delay, weights=strength)  # relative to the whole face (the reference)
    delay_err = 3 + 2.5 * (PULSE_PCT / strength) * np.sqrt(800 / pixels)
    snr = strength / strength_err
    confidence = np.clip(1 - np.exp(-snr / 4), 0, 0.98)
    reasons = [[] for _ in regions]

    # A few regions the server wouldn't trust, each for a reason it can give.
    centre = np.array([reg.centre for reg in regions])
    nose = (np.abs(centre[:, 0]) < 1.6) & (centre[:, 1] > -2.5) & (centre[:, 1] < 2.5)
    low = {}
    for k in np.argsort(pixels)[:3]:
        low[int(k)] = (0.3, "few pixels")
    right_side = [k for k, reg in enumerate(regions) if reg.side == "right"]
    for k in sorted(right_side, key=lambda k: centre[k, 0])[:2]:  # the right edge of the face
        low[int(k)] = (0.35, "turned away")
    low[int(np.flatnonzero(nose)[0])] = (0.2, "doesn't follow the heartbeat")
    for k, (c, why) in low.items():
        confidence[k] = c
        reasons[k] = [why]

    # Average beat: phase 0 = the whole face's peak; each region shifted by its delay.
    # Sign as in pulsescape/signal/maps.py: "how much darker than usual", + = more blood.
    theta = np.linspace(0, 2 * np.pi, 4096, endpoint=False)
    peak = theta[np.argmax(wave(theta))]
    norm = wave(peak)
    phase = 2 * np.pi * np.arange(BEAT_SAMPLES) / BEAT_SAMPLES
    f_hz = BPM / 60

    out_regions = []
    for k, reg in enumerate(regions):
        ok = confidence[k] >= 0.5
        beat = strength[k] * wave(peak + phase - 2 * np.pi * f_hz * delay[k] / 1000) / norm
        out_regions.append({
            "id": reg.id,
            "strength": r(strength[k]),
            "strength_err": r(strength_err[k]),
            "delay_ms": r(delay[k], 1),
            "delay_err_ms": r(delay_err[k], 1),
            "correlation": r(snr[k] / (snr[k] + 2) if ok else 0.15, 3),
            "confidence": r(confidence[k], 3),
            "reasons": reasons[k],
            "pixels": int(round(pixels[k])),
            "beat": [r(b) for b in beat] if ok else None,
        })

    by_id = {reg.id: k for k, reg in enumerate(regions)}
    pairs, right_sum, left_sum, var = [], 0.0, 0.0, 0.0
    for reg in regions:
        if reg.side != "right":
            continue
        kr, kl = by_id[reg.id], by_id[reg.mirror]
        if confidence[kr] < 0.5 or confidence[kl] < 0.5:
            pairs.append({"right": reg.id, "left": reg.mirror, "ratio": None, "ratio_err": None, "significant": False})
            continue
        ratio = strength[kl] / strength[kr]
        err = ratio * math.hypot(strength_err[kl] / strength[kl], strength_err[kr] / strength[kr])
        pairs.append({"right": reg.id, "left": reg.mirror, "ratio": r(ratio, 3), "ratio_err": r(err, 3),
                      "significant": bool(abs(ratio - 1) > 2 * err)})
        right_sum += strength[kr]
        left_sum += strength[kl]
        var += strength_err[kr] ** 2 + strength_err[kl] ** 2
    total = right_sum + left_sum
    index = (left_sum - right_sum) / total  # as pulsescape/signal/symmetry.py: negative = left weaker
    index_err = 2 * math.sqrt(var) * max(right_sum, left_sum) / total**2

    # The baseline: the same face without the asymmetry, from a longer session
    # (so its own uncertainty is smaller: 0.6x this map's).
    base_strength = base_rel * PULSE_PCT
    base_err = 0.6 * strength_err
    compare = []
    for k, reg in enumerate(regions):
        if confidence[k] < 0.5:
            compare.append({"id": reg.id, "change": None, "change_err": None, "significant": False})
            continue
        change = strength[k] / base_strength[k] - 1
        err = (1 + change) * math.hypot(strength_err[k] / strength[k], base_err[k] / base_strength[k])
        compare.append({"id": reg.id, "change": r(change), "change_err": r(err),
                        "significant": bool(abs(change) > 2 * err)})
    weaker = [c for c in compare if c["significant"] and c["change"] < 0]
    stronger = [c for c in compare if c["significant"] and c["change"] > 0]
    summary = (f"Weaker than the baseline in {len(weaker)} regions, stronger in {len(stronger)}; "
               f"no significant change in {sum(c['change'] is not None for c in compare) - len(weaker) - len(stronger)}; "
               f"{sum(c['change'] is None for c in compare)} not compared (low confidence).")

    message = {
        "type": "map",
        "recording": "fixture-demo",
        "phone": "connected",
        "status": "ok",
        "seconds": 30.0,
        "needed": 20.0,
        "window_s": 30.0,
        "bpm": 72.1,
        "reference_snr_db": 14.8,
        "beat_samples": BEAT_SAMPLES,
        "regions": out_regions,
        "symmetry": {"pairs": pairs, "index": r(index), "index_err": r(index_err),
                     "significant": bool(abs(index) > 2 * index_err)},
        "landmarks": [[r(c, 5) for c in p] for p in portrait_landmarks(load_canonical_face(), features)],
        "baseline": {"name": "demo-symmetric", "compare": {"regions": compare, "summary": summary}},
    }
    OUT.parent.mkdir(parents=True, exist_ok=True)
    with OUT.open("w", encoding="utf-8", newline="\n") as f:
        json.dump(message, f, separators=(",", ":"), allow_nan=False)
        f.write("\n")
    print(f"wrote {OUT.relative_to(REPO)}: {len(out_regions)} regions, {len(low)} low-confidence, "
          f"symmetry index {index:.3f} +/- {index_err:.3f}")


if __name__ == "__main__":
    main()
