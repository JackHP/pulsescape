# The messages between the parts

What the phone, the map maths and the viewer send each other. All three rely
on it, so a change here is a change in each of them. Regions: `shared/regions.json`
(`pulsescape/regions.py`: `load_regions()` gives them in file order; that
order is THE region order everywhere below).

## 1. Frames carry region averages (protocol v2)

- Header offset 58 (was reserved u16) = number of regions R. Protocol
  version byte = 2. After the P patch records come R region records, same
  20-byte layout as patches: f32 r, g, b, clipped fraction, u32 pixel count.
- `Frame` gains `region_rgb (R, 3) float32`, `region_clipped (R,) float32`,
  `region_count (R,) uint32` (empty arrays, R = 0, for v1 frames).
- The server still decodes v1 (old recordings). The phone sends v2 only.
- The hello message gains `"regions": [ids in order]`; the server warns on a
  mismatch with its own regions.json (like patches). Recording meta stores
  the regions.json content under `"regions"` (like `"patches"`).

## 2. Synthetic data with a known pulse map

`pulsescape/synthetic.py`: `region_colours(t_ms, rng, strength, delay_ms,
pixels, bpm, ...) -> (N, R, 3)` and `demo_pattern(regions, asymmetry) ->
(strength, delay_ms)`. The simulator sends region colours from these
(default `demo_pattern`, symmetric); tests use them to check the maths
recovers the known map.

## 3. Map maths (`pulsescape/signal/maps.py`)

```python
compute_map(t_ms, rgb, count, usable, regions, *, fs=30.0, clipped=None,
            facing=None, motion=None, window_s=MAP_WINDOW_S) -> dict
```
- `t_ms (N,)` frame times; `rgb (N, R, 3)`; `count (N, R)`;
  `usable (N,) bool` (face found and all regions measured);
  `regions` = `load_regions()` list; `clipped (N, R)`, `facing (N, R)` (cos of
  the angle between each region and the camera, from the current landmarks;
  see `pulsescape/confidence`), `motion (N,)` (face movement, px per frame):
  optional, used by confidence when given.
- Returns a JSON-safe dict (no NaN; None where unknown):

```json
{
  "status": "ok" | "warming_up",
  "seconds": 23.4, "needed": 20.0, "window_s": 30.0,
  "bpm": 72.1, "reference_snr_db": 15.2, "reference_regions": 80,
  "beat_samples": 32,
  "regions": [
    {"id": "R01", "strength": 0.38, "strength_err": 0.04,
     "delay_ms": 12.0, "delay_err_ms": 6.0,
     "correlation": 0.81, "confidence": 0.9, "reasons": [],
     "pixels": 812, "beat": [32 floats] | null, "weak": false}
  ],
  "symmetry": {
    "pairs": [{"right": "R01", "left": "L01", "ratio": 0.97, "ratio_err": 0.08,
               "significant": false}],
    "index": 0.03, "index_err": 0.02, "significant": false
  }
}
```
- `reference_regions`: how many regions formed the reference heartbeat
  (regions whose colour swings far more than their pixel count explains,
  e.g. talking or a hand, are left out; null while warming up). A region
  swinging 4-8x more than the calm ones loses confidence, reason "colour
  disturbed (moving, talking or covered?)".
- `strength`: amplitude of the part of the region's colour change that moves
  in step with the reference heartbeat, in % of the region's brightness.
- `delay_ms`: how late the region's pulse is relative to the reference
  (positive = later). `*_err`: one standard uncertainty.
- `confidence` 0..1 and `reasons` (short plain words, e.g. "few pixels",
  "turned away", "doesn't follow the heartbeat", "moving", "clipped").
  The viewer greys out regions below 0.5.
- `weak`: true for a region that is not confident only
  because its pulse is too small to follow, though it was measured well
  (quality at least 0.9, not out of step) and what it measured plus **3** of
  its uncertainties is still below the typical strength (the median of the
  confident regions, which needs a third of the face confident). Its
  `confidence` and `reasons` are unchanged. The viewer may draw such a
  region by its strength ("pulses less than the rest of this face") instead
  of "not trusted", and the baseline comparison includes it. Absent in older
  saved maps: read as false.
- `beat`: the region's average heartbeat over one cycle (`beat_samples`
  points, phase 0 = the reference beat's peak), in % of brightness, sign:
  **positive = darker than usual = more blood** (so the beat peaks at point 0);
  null when not confident.
- `symmetry.pairs` in R01..R42 order; `ratio` = left strength / right
  strength (null when the right side's strength is under 2 uncertainties);
  `index` = (left - right) / (left + right), positive = left stronger.
- `significant` (symmetry pairs, the index, baseline changes) means beyond
  **3** uncertainties: with 42 pairs or 84 regions tested every second, 2
  would flag a few by chance in every map.
- No clear whole-face heartbeat: `status` stays "ok" but `bpm` is null,
  no region has a strength, reason "no heartbeat found". Such a map can't be
  saved as a baseline.
- The hub adds `status: "no_regions"` (map message only) for a source whose
  frames carry no region colours (v1 recordings, `?regions=0`, or a phone
  with a different regions.json).

## 4. Baseline (`pulsescape/baseline.py`)

`save_baseline(map_result, name, meta) -> Path` (JSON under
`config.BASELINES_DIR` = `baselines/`, gitignored: physiological data);
`list_baselines()`; `load_baseline(name)`;
`compare(map_result, baseline) -> {"regions": [{"id", "change", "change_err",
"significant"}], "summary": str}`. `change` = strength now / baseline - 1.
Compared: regions confident in the baseline and, now, confident or "weak"
(section 3). `GET /api/baselines/{name}` returns the saved baseline
(`{"format", "name", "saved_at", "meta", "map"}`; 404 if none, 400 for a
name that is not plain): the new screen's "before" face reads it.

## 5. Live map message (server -> viewer, about once a second)

`compute_map(...)` result plus:
`{"type": "map", "recording": "...", "phone": "connected" | "replaying",
"landmarks": [[x, y, z] x 478] (latest frame, 0..1 like MediaPipe),
"baseline": null | {"name", "compare": <compare() result>}}`.
Viewer -> server: `{"type": "save_baseline", "name": "..."}`,
`{"type": "use_baseline", "name": "..." | null}`; server -> viewer:
`{"type": "baselines", "items": [{"name", "saved_at", "bpm",
"confident_regions", "meta"}], "active": name | null}` (on connect and after
every change), or `{"type": "error", "message"}`. Names: 1-40 letters,
digits, spaces, - or _, starting with a letter or digit. A baseline is the
latest map with a heartbeat of the source on screen.

## 6. Viewer (`web/viewer/face3d.js`, three.js vendored)

Draws the face mesh from `landmarks` (falls back to the canonical face from
`/shared/canonical_face_model.obj`) with each region's triangles coloured by
the chosen view: strength, timing, confidence, symmetry, change vs
baseline, or the heartbeat animation (each region's `beat` cycled in slow
motion). Regions below confidence 0.5 are grey; left-out skin is neutral.
A "weak" region (section 3) is drawn by its strength in the views of pulse
strength (pulse on the face, strength, change) and stays grey in the others.
A legend states units and "estimated, experimental". Old map data is
dimmed exactly like the other results ("last map shown, not live").
three.js is pinned and hash-checked by `pulsescape vendor`, like MediaPipe.
