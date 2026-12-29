// 3D face for the pulse map: the face mesh, coloured region by region.
//
// Two halves:
//  1. Pure helpers (no three.js, no DOM): colour scales, how each view turns
//     a region's numbers into a colour, the slow-motion heartbeat, and the
//     face's shape from the phone's landmarks. tests/js_face3d.mjs tests them
//     in node.
//  2. createFace3D(): the three.js drawing. three.js is imported only when it
//     is called, so node can import this file without three.js.
//
// Everything shown is an ESTIMATE from an experimental method; the page says
// so next to the colours.

// ---- colour scales ------------------------------------------------------------------
//
// Chosen to read correctly for colour-blind viewers and in greyscale:
//  - viridis / plasma: brightness rises steadily from one end to the other,
//    so "more" always looks lighter, whatever colours you can tell apart.
//    (Neither passes through grey, which here means "not trusted".)
//  - blueRed (ColorBrewer RdYlBu, reversed): blue = less / earlier,
//    pale yellow = no difference, red = more / later. Blue vs red stays
//    distinguishable with the common red-green colour blindness.
//  - flush (ColorBrewer OrRd): pale peach -> dark red, for the heartbeat.

const hex = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255);

export const SCALES = {
  viridis: ["#440154", "#481a6c", "#472f7d", "#414487", "#39568c", "#31688e", "#2a788e", "#23888e",
            "#1f988b", "#22a884", "#35b779", "#54c568", "#7ad151", "#a5db36", "#d2e21b", "#fde725"].map(hex),
  plasma: ["#0d0887", "#46039f", "#7201a8", "#9c179e", "#bd3786", "#d8576b", "#ed7953", "#fb9f3a",
           "#fdca26", "#f0f921"].map(hex),
  blueRed: ["#313695", "#4575b4", "#74add1", "#abd9e9", "#e0f3f8", "#ffffbf", "#fee090", "#fdae61",
            "#f46d43", "#d73027", "#a50026"].map(hex),
  flush: ["#fee8c8", "#fdd49e", "#fdbb84", "#fc8d59", "#ef6548", "#d7301f", "#b30000", "#7f0000"].map(hex),
};

// Regions the server isn't confident about are greyed out, not guessed.
export const LOW_CONFIDENCE = 0.5;
export const LOW_CONFIDENCE_RGB = hex("#6e6e6e"); // measured, but not trusted: mid grey
export const NOT_MEASURED_RGB = hex("#cfcfcf"); // eyes, brows, lips, nostrils, edges: light grey
// Differences within their own uncertainty are drawn faded towards "no difference".
export const FADE = 0.7;

const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));

/** Colour at position t (0..1) along a scale, as sRGB [r, g, b] in 0..1. null if t isn't a number. */
export function scaleColour(name, t) {
  const stops = SCALES[name];
  if (!stops || typeof t !== "number" || !Number.isFinite(t)) return null;
  const x = clamp(t, 0, 1) * (stops.length - 1);
  const i = Math.min(stops.length - 2, Math.floor(x));
  const f = x - i;
  return stops[i].map((c, k) => c + (stops[i + 1][k] - c) * f);
}

/** CSS gradient of a scale, left = t 0, right = t 1 (legend bar); fade > 0: as drawn when faded. */
export function scaleGradientCss(name, fade = 0) {
  const stops = SCALES[name];
  const mid = scaleColour(name, 0.5);
  const parts = stops.map((c, i) => `${rgbCss(mix(c, mid, fade))} ${((i / (stops.length - 1)) * 100).toFixed(1)}%`);
  return `linear-gradient(to right, ${parts.join(", ")})`;
}

export const rgbCss = (c) => `rgb(${c.map((v) => Math.round(clamp(v, 0, 1) * 255)).join(", ")})`;

export const mix = (a, b, f) => a.map((v, k) => v + (b[k] - v) * f);

/** Screen colours (sRGB) -> the linear light values WebGL mixes lighting in. */
export function srgbToLinear(c) {
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

/** A round number >= x for a scale's end (1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8 x 10^k). */
export function niceCeil(x) {
  if (!(x > 0) || !Number.isFinite(x)) return 1;
  const p = 10 ** Math.floor(Math.log10(x));
  for (const m of [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]) if (m * p >= x * (1 - 1e-9)) return m * p;
  return 10 * p;
}

const finite = (v) => typeof v === "number" && Number.isFinite(v);
const isConfident = (r) => finite(r?.confidence) && r.confidence >= LOW_CONFIDENCE;
/**
 * "Weak": the server's mark for a region that is not trusted only because its
 * pulse is too small to follow, though it was measured well (signal/maps.py,
 * weaker_than_the_rest). Such a region has a real answer: it pulses less than
 * the rest of this face. The views that show how STRONG the pulse is draw it
 * by its strength; the others (when it arrives, its shape) have nothing to
 * show for it and keep it as "not trusted".
 */
export const isWeak = (r) => r?.weak === true && !isConfident(r);
const SHOWS_WEAK = ["flush", "strength", "change"];

// ---- the slow-motion heartbeat --------------------------------------------------------
//
// The server lines up many heartbeats and averages them, per region: `beat` is
// one average cycle as `beat_samples` (32) points, point 0 at the moment the
// whole face's pulse peaks. To play it we go round that cycle slowly and,
// between two stored points, draw a straight line between them (linear
// interpolation). The cycle wraps: after the last point comes the first.

/** A region's beat value at `phase` (0..1 = one heartbeat, wraps around). */
export function beatAt(beat, phase) {
  if (!Array.isArray(beat) || beat.length === 0 || !finite(phase)) return null;
  const n = beat.length;
  const x = (((phase % 1) + 1) % 1) * n;
  const i = Math.floor(x) % n;
  const j = (i + 1) % n;
  const a = beat[i];
  const b = beat[j];
  if (!finite(a) || !finite(b)) return null;
  return a + (b - a) * (x - Math.floor(x));
}

/** Where we are in the slowed-down heartbeat: 0..1, one cycle every `periodS` seconds. */
export function slowPhase(nowMs, startMs, periodS) {
  const p = (nowMs - startMs) / 1000 / periodS;
  return ((p % 1) + 1) % 1;
}

// ---- views: a region's numbers -> a colour ------------------------------------------------

const SYMMETRY_LOG2 = Math.log2(1.5); // the symmetry scale ends at 1.5x (and 1/1.5x)

export const VIEWS = {
  strength: {
    label: "Strength", scale: "viridis",
    title: "Estimated pulse strength",
    unit: "% of the skin's brightness that changes with each heartbeat",
    ends: ["weaker", "stronger"],
  },
  timing: {
    label: "Timing", scale: "blueRed", diverging: true,
    title: "Estimated pulse delay vs the whole face",
    unit: "milliseconds; + = the pulse arrives later than the whole-face average",
    ends: ["earlier", "later"],
  },
  confidence: {
    label: "Confidence", scale: "plasma",
    title: "Confidence of each region's estimate",
    unit: "0 to 1; below 0.5 a region is greyed out in the other views",
    ends: ["low", "high"],
  },
  symmetry: {
    label: "Left vs right", scale: "blueRed", diverging: true,
    title: "Each region vs its mirror region on the other side",
    unit: "ratio of estimated strengths (this region / its mirror)",
    ends: ["weaker than its mirror", "stronger"],
  },
  change: {
    label: "Change vs baseline", scale: "blueRed", diverging: true,
    title: "Change in estimated strength vs the chosen baseline",
    unit: "% change (now / baseline - 1)",
    ends: ["weaker than baseline", "stronger"],
  },
  animation: {
    // The server's beat is "how much darker than usual, in % of brightness":
    // positive = darker = more blood (pulsescape/signal/maps.py).
    label: "Heartbeat (slow motion)", scale: "flush",
    title: "Average heartbeat per region, in slow motion",
    unit: "how much darker than usual the skin is, in % of its brightness (+ = darker: more blood)",
    ends: ["lighter", "darker (more blood)"],
  },
  flush: {
    // Not a scale of one number: red and blue amounts (flushAmounts above). The legend is its own.
    label: "Pulse on the face", scale: "blueRed", custom: true,
    title: "Estimated pulse on the face, exaggerated",
    unit: "red: flushes with each heartbeat, redder where the pulse is stronger · blue: pulses less than the rest of this face",
    ends: ["pulses less", "pulses"],
  },
};

// ---- "Pulse on the face": red where it pulses, blue where it pulses less ---------------------
//
// The other views turn one number per region into a colour from a scale.
// This one shows the pulse the way the phone's Pulse view does: the face
// itself, flushing with each heartbeat, far more strongly than in reality
// (the real change is about a thousandth of the skin's brightness).
//
//  - RED, pumping. Every trusted region flushes red in time with the
//    heartbeat. How red at the top of a beat depends on how strongly the
//    region pulses compared with what is TYPICAL for this face right now
//    (the middle value of all trusted regions): typical = half red, twice
//    typical or more = as red as it gets, half typical = a quarter red.
//  - BLUE, steady. A region that pulses clearly less than typical is tinted
//    blue: nothing above 0.8 of typical, growing to full blue at 0.3 or less.
//    "Clearly" = the shortfall is more than twice the strength's own
//    uncertainty; a shortfall that could be noise is drawn faint.
//  - The timing is the whole face's (the average beat of the trusted
//    regions); only the AMOUNT differs from place to place, as on the phone.
//
// "Less than the rest of this face", never less than some outside norm: the
// map has no such norm, and the page must not suggest one.
export const FLUSH = {
  red: hex("#d73027"),
  blue: hex("#4575b4"),
  skin: hex("#ead9cf"), // the mask's plain colour in this view (a scan shows its own skin instead)
  redAtTypical: 0.5,
  redMax: 0.9,
  blueFrom: 0.8,
  blueFull: 0.3,
  blueMax: 0.75,
  faint: 0.3,
};

/** The middle value (median) of the trusted regions' strengths: "typical for this face now". null if too few. */
export function typicalStrength(map) {
  const s = (map?.regions ?? []).filter((r) => isConfident(r) && finite(r.strength) && r.strength > 0).map((r) => r.strength);
  return s.length >= 3 ? median(s) : null;
}

/**
 * How red and how blue one region is drawn, both 0..1.
 * r: the region's numbers from the map. typical: typicalStrength().
 * pump: where the heartbeat is right now, 0 (between beats) .. 1 (the top of a beat).
 */
export function flushAmounts(r, typical, pump) {
  if (!finite(r?.strength) || !finite(typical) || !(typical > 0)) return { red: 0, blue: 0, sure: false };
  const rel = Math.max(0, r.strength) / typical; // 1 = pulses like the typical region
  const red = Math.min(FLUSH.redMax, FLUSH.redAtTypical * rel) * clamp(pump, 0, 1);
  const lack = clamp((FLUSH.blueFrom - rel) / (FLUSH.blueFrom - FLUSH.blueFull), 0, 1);
  const sure = finite(r.strength_err) && typical - r.strength > 2 * r.strength_err;
  return { red, blue: FLUSH.blueMax * lack * (sure ? 1 : FLUSH.faint), sure };
}

/**
 * Where the heartbeat is at `phase` (0..1 = one beat), as 0 (the skin at its
 * lightest) .. 1 (at its darkest: the most blood). From the average beat of
 * the trusted regions; a plain wave if the map carries no beat shapes.
 */
export function pumpAt(beat, phase) {
  if (!finite(phase)) return 0;
  const usable = Array.isArray(beat) && beat.length > 1 && beat.every(finite);
  const lo = usable ? Math.min(...beat) : 0;
  const hi = usable ? Math.max(...beat) : 0;
  if (!usable || !(hi - lo > 1e-9)) return 0.5 + 0.5 * Math.cos(2 * Math.PI * phase); // phase 0 = the peak
  return clamp((beatAt(beat, phase) - lo) / (hi - lo), 0, 1);
}

const signed = (v, digits = 0) => `${v > 0 ? "+" : v < 0 ? "−" : ""}${Math.abs(v).toFixed(digits)}`;
const trim = (v) => String(Number(v.toFixed(3)));

/**
 * The value range a view's colours span, and the legend's ticks.
 * Strength, timing and the heartbeat follow the data (rounded up, so the
 * scale doesn't jump with every update); the comparisons use fixed ranges.
 */
export function viewRange(view, map) {
  const confident = (map?.regions ?? []).filter(isConfident);
  const maxOf = (values, floor) => Math.max(floor, ...values.filter(finite));
  switch (view) {
    case "strength": {
      const max = niceCeil(maxOf(confident.map((r) => r.strength), 0.05));
      return { min: 0, max, ticks: [0, max / 2, max], format: (v) => `${trim(v)}%` };
    }
    case "timing": {
      // 90th percentile, not the maximum: one odd region shouldn't wash out the rest
      // (regions beyond the scale just get its end colour).
      const delays = confident.map((r) => Math.abs(r.delay_ms)).filter(finite).sort((a, b) => a - b);
      const p90 = delays.length ? delays[Math.floor(0.9 * (delays.length - 1))] : 0;
      const m = niceCeil(Math.max(20, p90));
      return { min: -m, max: m, ticks: [-m, 0, m], format: (v) => `${signed(v)} ms` };
    }
    case "confidence":
      return { min: 0, max: 1, ticks: [0, 0.5, 1], format: (v) => trim(v) };
    case "symmetry":
      return {
        min: -SYMMETRY_LOG2, max: SYMMETRY_LOG2,
        ticks: [-SYMMETRY_LOG2, Math.log2(0.8), 0, Math.log2(1.25), SYMMETRY_LOG2],
        format: (v) => `${(2 ** v).toFixed(2)}×`,
      };
    case "change":
      return { min: -40, max: 40, ticks: [-40, -20, 0, 20, 40], format: (v) => `${signed(v)}%` };
    case "animation": {
      const peaks = confident.map((r) => (Array.isArray(r.beat) ? Math.max(...r.beat.filter(finite).map(Math.abs)) : NaN));
      const m = niceCeil(maxOf(peaks, 0.02));
      return { min: -m, max: m, ticks: [-m, 0, m], format: (v) => `${signed(v, 2)}%` };
    }
    default:
      return { min: 0, max: 1, ticks: [], format: String };
  }
}

/** Position 0..1 of a value along the view's colour scale. */
export function valueToT(view, value, range) {
  return (value - range.min) / (range.max - range.min);
}

/** Per region id: its strength relative to its mirror region, from the server's pairs. */
export function symmetryById(map) {
  const out = new Map();
  for (const p of map?.symmetry?.pairs ?? []) {
    if (!finite(p.ratio) || p.ratio <= 0) continue; // ratio = left strength / right strength
    out.set(p.left, { ratio: p.ratio, significant: !!p.significant, mirror: p.right, err: p.ratio_err });
    out.set(p.right, { ratio: 1 / p.ratio, significant: !!p.significant, mirror: p.left,
                       err: finite(p.ratio_err) ? p.ratio_err / p.ratio ** 2 : null });
  }
  return out;
}

/** Per region id: its change vs the baseline, from the map's baseline comparison. */
export function changeById(map) {
  const out = new Map();
  for (const c of map?.baseline?.compare?.regions ?? []) out.set(c.id, c);
  return out;
}

/** Everything the views need about one map, worked out once per map message. */
export function mapContext(map) {
  const byId = new Map((map?.regions ?? []).map((r) => [r.id, r]));
  return {
    map, byId, symmetry: symmetryById(map), change: changeById(map), ok: map?.status === "ok",
    typical: typicalStrength(map), // for the "Pulse on the face" view
    beat: meanBeat(map),
  };
}

/**
 * What a view shows for one region:
 *   {kind: "value", value, faded}  a number to colour (faded: within its uncertainty)
 *   {kind: "low"}                  greyed out: the server isn't confident (and the region
 *                                  isn't "weak" in a view that shows strength: isWeak above)
 *   {kind: "none"}                 nothing to show (no map yet / no baseline chosen)
 */
export function regionValue(view, id, ctx, phase = 0) {
  if (!ctx?.ok) return { kind: "none" };
  const r = ctx.byId.get(id);
  if (!r) return { kind: "none" };
  if (view === "confidence") return finite(r.confidence) ? { kind: "value", value: r.confidence } : { kind: "low" };
  if (!isConfident(r) && !(isWeak(r) && SHOWS_WEAK.includes(view))) return { kind: "low" };
  switch (view) {
    case "strength":
      return finite(r.strength) ? { kind: "value", value: r.strength } : { kind: "low" };
    case "timing": {
      if (!finite(r.delay_ms)) return { kind: "low" };
      // Faded unless the delay is more than 2 standard uncertainties away from 0.
      const faded = !(finite(r.delay_err_ms) && Math.abs(r.delay_ms) > 2 * r.delay_err_ms);
      return { kind: "value", value: r.delay_ms, faded };
    }
    case "symmetry": {
      const s = ctx.symmetry.get(id);
      if (!s || !isConfident(ctx.byId.get(s.mirror))) return { kind: "low" };
      return { kind: "value", value: Math.log2(s.ratio), faded: !s.significant };
    }
    case "change": {
      if (!ctx.map.baseline) return { kind: "none" };
      const c = ctx.change.get(id);
      if (!c || !finite(c.change)) return { kind: "low" };
      return { kind: "value", value: c.change * 100, faded: !c.significant };
    }
    case "animation": {
      const v = beatAt(r.beat, phase);
      return v == null ? { kind: "low" } : { kind: "value", value: v };
    }
    case "flush":
      // value: its strength compared with the typical one; the colours come from flushAmounts().
      if (!finite(r.strength) || !finite(ctx.typical)) return { kind: "low" };
      return { kind: "value", value: r.strength / ctx.typical, region: r };
    default:
      return { kind: "none" };
  }
}

/** The colour (sRGB 0..1) a view gives one region. */
export function regionColour(view, id, ctx, range, phase = 0) {
  const v = regionValue(view, id, ctx, phase);
  if (v.kind === "none") return NOT_MEASURED_RGB;
  if (v.kind === "low") return LOW_CONFIDENCE_RGB;
  if (view === "flush") {
    // On the mask: plain "skin", the steady blue on it, the red flush over both.
    const { red, blue } = flushAmounts(v.region, ctx.typical, pumpAt(ctx.beat, phase));
    return mix(mix(FLUSH.skin, FLUSH.blue, blue), FLUSH.red, red);
  }
  const scale = VIEWS[view].scale;
  const rgb = scaleColour(scale, valueToT(view, v.value, range));
  return v.faded ? mix(rgb, scaleColour(scale, 0.5), FADE) : rgb;
}

/** Colours for all regions, in the order of `ids`. */
export function regionColours(view, ids, ctx, range, phase = 0) {
  return ids.map((id) => regionColour(view, id, ctx, range, phase));
}

/** The average beat over the confident regions (for the little phase chart). */
export function meanBeat(map) {
  const beats = (map?.regions ?? []).filter((r) => isConfident(r) && Array.isArray(r.beat) && r.beat.every(finite));
  if (!beats.length) return null;
  const n = beats[0].beat.length;
  return Array.from({ length: n }, (_, k) => beats.reduce((s, r) => s + (r.beat[k] ?? 0), 0) / beats.length);
}

const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/** Left vs right in plain words, with its uncertainty. Returns {text, cls}. */
export function symmetrySummary(map) {
  const sym = map?.symmetry;
  if (map?.status !== "ok" || !sym || !Array.isArray(sym.pairs)) {
    return { text: "Left vs right: not available yet.", cls: "dim" };
  }
  const byId = new Map((map.regions ?? []).map((r) => [r.id, r]));
  const usable = sym.pairs.filter((p) => finite(p.ratio) && p.ratio > 0
    && isConfident(byId.get(p.left)) && isConfident(byId.get(p.right)));
  if (usable.length < 3) {
    return { text: `Left vs right: too few confident pairs to compare (${usable.length} of ${sym.pairs.length}).`, cls: "dim" };
  }
  const med = median(usable.map((p) => p.ratio));
  const nSig = usable.filter((p) => p.significant).length;
  // index = (left total - right total) / (left + right): negative = left weaker, 0 = same.
  const index = finite(sym.index)
    ? `asymmetry index ${signed(sym.index, 2)}${finite(sym.index_err) ? ` ± ${sym.index_err.toFixed(2)}` : ""} ` +
      "((left − right) / (left + right); 0 = same on both sides)"
    : "no asymmetry index";
  const pairs = `median left/right strength ratio ${med.toFixed(2)} over ${usable.length} confident pairs`;
  let text;
  let cls = "";
  if (sym.significant && Math.abs(med - 1) > 0.005) {
    const weaker = med < 1 ? "left" : "right";
    text = `Left vs right: your ${weaker} side pulses more weakly, by about ${Math.round(Math.abs(1 - med) * 100)}% ` +
      `(${pairs}; ${index}: beyond the uncertainty).`;
    cls = "accent";
  } else if (sym.significant) {
    text = `Left vs right: a difference beyond the uncertainty, but no clear weaker side (${pairs}; ${index}).`;
    cls = "accent";
  } else {
    text = `Left vs right: no clear difference (${pairs}; ${index}: within the uncertainty).`;
  }
  text += nSig ? ` ${nSig} of ${usable.length} pairs differ beyond their own uncertainty.` : "";
  return { text, cls };
}

/** "Phone disconnected: last reading shown, not live" -> the same reason for the map. */
export function staleMapText(text) {
  const t = String(text ?? "").trim();
  if (/last reading shown/.test(t)) return t.replace(/last reading shown(, not live)?/, "last map shown, not live");
  const reason = t.replace(/[:.\s]+$/, "");
  return reason ? `${reason}: last map shown, not live` : "Last map shown, not live";
}

// ---- the face's shape ------------------------------------------------------------------

/** The canonical face file: 468 vertices (cm) and its triangles (0-based landmark numbers). */
export function parseObj(text) {
  const vertices = [];
  const triangles = [];
  for (const line of text.split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    if (parts[0] === "v") vertices.push(+parts[1], +parts[2], +parts[3]);
    else if (parts[0] === "f") for (const p of parts.slice(1, 4)) triangles.push(parseInt(p, 10) - 1);
  }
  return { vertices: Float32Array.from(vertices), triangles: Uint32Array.from(triangles) };
}

const triKey = (a, b, c) => [a, b, c].sort((x, y) => x - y).join(",");

/** For each mesh triangle, the index of the region it belongs to (-1: not measured). */
export function triangleRegions(triangles, regions) {
  const owner = new Map();
  regions.forEach((r, k) => r.triangles.forEach(([a, b, c]) => owner.set(triKey(a, b, c), k)));
  const out = new Int16Array(triangles.length / 3).fill(-1);
  for (let t = 0; t < out.length; t++) {
    const k = owner.get(triKey(triangles[3 * t], triangles[3 * t + 1], triangles[3 * t + 2]));
    if (k !== undefined) out[t] = k;
  }
  return out;
}

// Small 3x3 matrix helpers (row-major arrays of 9 numbers).
const mat = {
  mul: (a, b) => Array.from({ length: 9 }, (_, i) => {
    const r = Math.floor(i / 3), c = i % 3;
    return a[3 * r] * b[c] + a[3 * r + 1] * b[3 + c] + a[3 * r + 2] * b[6 + c];
  }),
  t: (a) => [a[0], a[3], a[6], a[1], a[4], a[7], a[2], a[5], a[8]],
  det: (a) => a[0] * (a[4] * a[8] - a[5] * a[7]) - a[1] * (a[3] * a[8] - a[5] * a[6]) + a[2] * (a[3] * a[7] - a[4] * a[6]),
  inv(a) {
    const d = mat.det(a);
    if (!Number.isFinite(d) || Math.abs(d) < 1e-12) return null;
    const m = [
      a[4] * a[8] - a[5] * a[7], a[2] * a[7] - a[1] * a[8], a[1] * a[5] - a[2] * a[4],
      a[5] * a[6] - a[3] * a[8], a[0] * a[8] - a[2] * a[6], a[2] * a[3] - a[0] * a[5],
      a[3] * a[7] - a[4] * a[6], a[1] * a[6] - a[0] * a[7], a[0] * a[4] - a[1] * a[3],
    ];
    return m.map((v) => v / d);
  },
};

/** The canonical face, centred and mirrored for display (cm). */
export function canonicalShape(vertices, { mirror = true } = {}) {
  return centreShape(Float32Array.from(vertices, (v, i) => (mirror && i % 3 === 0 ? -v : v)));
}

function centreShape(p) {
  const lo = [Infinity, Infinity, Infinity];
  const hi = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < p.length; i++) {
    lo[i % 3] = Math.min(lo[i % 3], p[i]);
    hi[i % 3] = Math.max(hi[i % 3], p[i]);
  }
  for (let i = 0; i < p.length; i++) p[i] -= (lo[i % 3] + hi[i % 3]) / 2;
  return p;
}

/**
 * The face's shape (cm, facing the viewer, centred) from the phone's landmarks.
 *
 * Landmarks are x, y in 0..1 of the camera frame and z depth (smaller =
 * closer to the camera). x and y use different units when the frame isn't
 * square, the head can be turned, and z's scale is the tracker's own. We
 * line the landmarks up with the canonical face by least squares: the best
 * 3x3 matrix M with landmarks ≈ M · canonical. Each row of M tells how much
 * one axis is stretched; dividing it out puts all three axes in cm. What's
 * left of M is the head's rotation, which we undo, so the face always faces
 * the viewer and only its SHAPE comes from the phone (the map is an average
 * over 30 s; the last frame's head angle wouldn't mean anything).
 *
 * The camera image is not mirrored (the subject's left is on the image's
 * right). mirror=true flips it to look like a mirror, as the phone screen
 * shows it: your right cheek on the right.
 *
 * aspect: frame height / width if known (then only depth is rescaled).
 * Returns Float32Array(468 * 3), or null if the landmarks can't be used.
 */
export function fitShape(landmarks, canonical, { aspect = null, mirror = true } = {}) {
  const n = canonical.length / 3;
  if (!Array.isArray(landmarks) || landmarks.length < n) return null;
  const P = new Float64Array(n * 3);
  const aspectKnown = finite(aspect) && aspect > 0;
  const ay = aspectKnown ? aspect : 1;
  for (let i = 0; i < n; i++) {
    const l = landmarks[i];
    if (!Array.isArray(l) || l.length < 3 || !l.every(finite)) return null;
    // Image axes -> x right, y up, z towards the camera (the canonical face's axes).
    P[3 * i] = l[0];
    P[3 * i + 1] = -l[1] * ay;
    P[3 * i + 2] = -l[2];
  }
  const centre = (a) => {
    const m = [0, 0, 0];
    for (let i = 0; i < a.length; i++) m[i % 3] += a[i] / n;
    return Float64Array.from(a, (v, i) => v - m[i % 3]);
  };
  const Pc = centre(P);
  const Cc = centre(canonical);
  // Least squares: M = (sum P C^T) (sum C C^T)^-1
  const A = new Array(9).fill(0);
  const B = new Array(9).fill(0);
  for (let i = 0; i < n; i++) {
    for (let r = 0; r < 3; r++) {
      for (let c = 0; c < 3; c++) {
        A[3 * r + c] += Pc[3 * i + r] * Cc[3 * i + c];
        B[3 * r + c] += Cc[3 * i + r] * Cc[3 * i + c];
      }
    }
  }
  const Binv = mat.inv(B);
  if (!Binv) return null;
  const M = mat.mul(A, Binv);
  let s = [0, 1, 2].map((r) => Math.hypot(M[3 * r], M[3 * r + 1], M[3 * r + 2]));
  if (!s.every((v) => v > 1e-9 && Number.isFinite(v))) return null;
  if (aspectKnown) s = [(s[0] + s[1]) / 2, (s[0] + s[1]) / 2, s[2]]; // true aspect known: one scale for x and y
  // The rotation: M with its stretch divided out, made exactly orthogonal
  // (repeatedly averaging it with its inverse-transpose converges to it).
  let R = M.map((v, i) => v / s[Math.floor(i / 3)]);
  for (let k = 0; k < 30; k++) {
    const inv = mat.inv(R);
    if (!inv) return null;
    const invT = mat.t(inv);
    const next = R.map((v, i) => (v + invT[i]) / 2);
    const done = next.every((v, i) => Math.abs(v - R[i]) < 1e-12);
    R = next;
    if (done) break;
  }
  const out = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    const q = [Pc[3 * i] / s[0], Pc[3 * i + 1] / s[1], Pc[3 * i + 2] / s[2]]; // cm
    for (let c = 0; c < 3; c++) {
      // canonical ≈ R^T · q (undo the head's rotation)
      out[3 * i + c] = R[c] * q[0] + R[3 + c] * q[1] + R[6 + c] * q[2];
    }
    if (mirror) out[3 * i] = -out[3 * i];
  }
  return centreShape(out);
}

// ---- drawing (three.js) -------------------------------------------------------------------

/**
 * Draw the face in `canvas`. Returns a controller:
 *   setShape(landmarks | null)   the face's shape (null: canonical face)
 *   setColours([rgb per region]) region colours, sRGB 0..1, in regions order
 *   onFrame(fn(nowMs))           called before each drawn frame (animation)
 *   onPick(fn(regionIndex))      region under the mouse / tapped (-1: none)
 *   resetView()
 *   getTurn() / setTurn({yaw, pitch})   how far it is turned (radians); pair.js keeps two faces alike
 * Throws if WebGL isn't available.
 */
export async function createFace3D(canvas, { obj, regions, features = {} }) {
  const THREE = await import("three");
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(28, 1, 1, 500);
  // Front-lit: soft light from everywhere plus a lamp just above the viewer,
  // fixed to the view (not the face), so turning the face never darkens it.
  // Mostly the soft light, so the colours stay close to the legend's.
  scene.add(new THREE.AmbientLight(0xffffff, 1.55));
  const lamp = new THREE.DirectionalLight(0xffffff, 1.6);
  lamp.position.set(0.15, 0.35, 1);
  scene.add(lamp);
  const group = new THREE.Group();
  scene.add(group);

  const nV = obj.vertices.length / 3;
  const tris = obj.triangles;
  const nT = tris.length / 3;
  const triRegion = triangleRegions(tris, regions);
  const canonical = canonicalShape(obj.vertices);

  // Which way round the triangles go decides which side WebGL treats as the
  // front. Mirroring flips it; check once that normals point at the viewer.
  let flip = false;
  {
    let z = 0;
    for (let t = 0; t < nT; t++) z += triNormal(canonical, tris[3 * t], tris[3 * t + 1], tris[3 * t + 2])[2];
    flip = z < 0;
  }
  const corner = (t, k) => tris[3 * t + (flip && k ? 3 - k : k)];

  // Every triangle gets its own 3 corners, so each region's colour stops
  // sharply at its edge; normals are shared (smooth shading).
  const positions = new Float32Array(nT * 9);
  const normals = new Float32Array(nT * 9);
  const colours = new Float32Array(nT * 9);
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
  geometry.setAttribute("normal", new THREE.BufferAttribute(normals, 3));
  geometry.setAttribute("color", new THREE.BufferAttribute(colours, 3));
  // Hatching: the mark for "measured, but not trusted" (setColours' second
  // argument). A region with the mark is drawn with thin diagonal stripes
  // darkened into its colour. The stripes are laid out on the screen, not on
  // the skin, so they stay evenly spaced as the face turns, like a hatch
  // printed over a drawing. Nothing is hatched unless a caller asks.
  const hatches = new Float32Array(nT * 3);
  geometry.setAttribute("hatch", new THREE.BufferAttribute(hatches, 1));
  const material = new THREE.MeshLambertMaterial({ vertexColors: true });
  const stripe = (6 * renderer.getPixelRatio()).toFixed(1); // screen pixels from one stripe to the next
  material.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader
      .replace("void main() {", () => "attribute float hatch;\nvarying float vHatch;\nvoid main() {\n  vHatch = hatch;");
    shader.fragmentShader = shader.fragmentShader
      .replace("void main() {", () => "varying float vHatch;\nvoid main() {")
      .replace("#include <color_fragment>", () => `#include <color_fragment>
  if (vHatch > 0.5) {
    float across = mod(gl_FragCoord.x + gl_FragCoord.y, ${stripe});
    diffuseColor.rgb *= mix(1.0, 0.42, step(across, ${stripe} * 0.34));
  }`);
  };
  const mesh = new THREE.Mesh(geometry, material);
  group.add(mesh);

  // Thin outlines of eyes, brows and lips, so the grey face still reads as a face.
  const segments = [];
  for (const name of ["eye_right", "eye_left", "brow_right", "brow_left", "lips_outer"]) {
    const loop = features[name];
    if (!Array.isArray(loop)) continue;
    const closed = !name.startsWith("brow");
    for (let i = 0; i < loop.length - (closed ? 0 : 1); i++) segments.push(loop[i], loop[(i + 1) % loop.length]);
  }
  const linePos = new Float32Array(segments.length * 3);
  const lineGeometry = new THREE.BufferGeometry();
  lineGeometry.setAttribute("position", new THREE.BufferAttribute(linePos, 3));
  group.add(new THREE.LineSegments(lineGeometry, new THREE.LineBasicMaterial({ color: 0x30363d })));

  const maskLines = group.children[group.children.length - 1];

  let shape = Float32Array.from(canonical); // what is drawn now
  let target = canonical; // where it is heading (a new shape eases in over ~0.3 s)
  const vertexNormals = new Float32Array(nV * 3);

  function writeShape() {
    vertexNormals.fill(0);
    for (let t = 0; t < nT; t++) {
      const [a, b, c] = [corner(t, 0), corner(t, 1), corner(t, 2)];
      const nrm = triNormal(shape, a, b, c); // area-weighted
      for (const v of [a, b, c]) for (let k = 0; k < 3; k++) vertexNormals[3 * v + k] += nrm[k];
    }
    for (let v = 0; v < nV; v++) {
      const l = Math.hypot(vertexNormals[3 * v], vertexNormals[3 * v + 1], vertexNormals[3 * v + 2]) || 1;
      for (let k = 0; k < 3; k++) vertexNormals[3 * v + k] /= l;
    }
    for (let t = 0; t < nT; t++) {
      for (let k = 0; k < 3; k++) {
        const v = corner(t, k);
        for (let d = 0; d < 3; d++) {
          positions[9 * t + 3 * k + d] = shape[3 * v + d];
          normals[9 * t + 3 * k + d] = vertexNormals[3 * v + d];
        }
      }
    }
    segments.forEach((v, i) => {
      for (let d = 0; d < 3; d++) linePos[3 * i + d] = shape[3 * v + d] + vertexNormals[3 * v + d] * 0.05;
    });
    geometry.attributes.position.needsUpdate = true;
    geometry.attributes.normal.needsUpdate = true;
    lineGeometry.attributes.position.needsUpdate = true;
    geometry.computeBoundingSphere();
  }
  writeShape();

  /** rgbs: a colour per region (null = not measured). hatched: per region, true = draw the hatch over it. */
  function setColours(rgbs, hatched = null, plain = NOT_MEASURED_RGB) {
    const lin = rgbs.map((c) => (c ? c.map(srgbToLinear) : null));
    const grey = plain.map(srgbToLinear);
    for (let t = 0; t < nT; t++) {
      const c = (triRegion[t] >= 0 && lin[triRegion[t]]) || grey;
      for (let k = 0; k < 3; k++) colours.set(c, 9 * t + 3 * k);
      hatches.fill(triRegion[t] >= 0 && hatched?.[triRegion[t]] ? 1 : 0, 3 * t, 3 * t + 3);
    }
    geometry.attributes.color.needsUpdate = true;
    geometry.attributes.hatch.needsUpdate = true;
  }
  setColours([]);

  function setShape(landmarks, opts = {}) {
    const fitted = landmarks ? fitShape(landmarks, obj.vertices, opts) : null;
    target = fitted ?? canonical;
    return !!fitted;
  }

  // ---- camera and size: keep the whole face in view whatever the box's shape
  function resize() {
    const w = Math.max(1, canvas.clientWidth);
    const h = Math.max(1, canvas.clientHeight);
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    const tan = Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
    const dist = Math.max(10 / tan, 8.9 / (tan * camera.aspect)); // the face is ~18 cm tall, 15.5 wide: ~10% margin
    camera.position.set(0, 0, dist + 5);
    camera.lookAt(0, 0, 0);
    camera.updateProjectionMatrix();
  }
  const observer = new ResizeObserver(resize);
  observer.observe(canvas);
  resize();

  // ---- gentle turning by dragging; double-click (or the button) faces it again
  let yaw = 0;
  let pitch = 0;
  let drag = null;
  let pickFn = null;
  let pointFn = null; // while set, a click reports the 3D point hit (matching a scan by hand)
  let overlay = null; // something shown instead of the mask: a scan of the face (scanface.js)
  let turn = { yaw: 1.2, pitch: 0.6 }; // how far the face may be turned (radians)
  const raycaster = new THREE.Raycaster();
  function hitAt(ev) {
    const rect = canvas.getBoundingClientRect();
    const ndc = new THREE.Vector2(((ev.clientX - rect.left) / rect.width) * 2 - 1, -((ev.clientY - rect.top) / rect.height) * 2 + 1);
    raycaster.setFromCamera(ndc, camera);
    return raycaster.intersectObject(overlay ? overlay.object : mesh, true)[0] ?? null;
  }
  function pick(ev) {
    if (!pickFn) return;
    const hit = hitAt(ev);
    pickFn(!hit ? -1 : overlay ? overlay.regionAt(hit) : triRegion[hit.faceIndex]);
  }
  /**
   * Show something else in the mask's place (or the mask again: null). The
   * overlay brings { object, regionAt(hit) }; free = it may be turned all the
   * way round (a scan not yet matched has no "front" we know of).
   */
  function setOverlay(next, { free = false } = {}) {
    if (overlay) group.remove(overlay.object);
    overlay = next ?? null;
    if (overlay) group.add(overlay.object);
    mesh.visible = !overlay;
    maskLines.visible = !overlay;
    turn = free ? { yaw: Infinity, pitch: 1.45 } : { yaw: 1.2, pitch: 0.6 };
    yaw = clamp(yaw, -turn.yaw, turn.yaw);
    pitch = clamp(pitch, -turn.pitch, turn.pitch);
  }
  canvas.addEventListener("pointerdown", (ev) => {
    drag = { x: ev.clientX, y: ev.clientY, yaw, pitch, moved: false };
    try {
      canvas.setPointerCapture(ev.pointerId); // keep turning even if the pointer leaves the canvas
    } catch { /* not a real pointer (e.g. a synthetic event): turning still works inside the canvas */ }
  });
  canvas.addEventListener("pointermove", (ev) => {
    if (!drag) return pick(ev);
    const dx = ev.clientX - drag.x;
    const dy = ev.clientY - drag.y;
    if (Math.abs(dx) + Math.abs(dy) > 3) drag.moved = true;
    yaw = clamp(drag.yaw + dx * 0.008, -turn.yaw, turn.yaw);
    pitch = clamp(drag.pitch + dy * 0.006, -turn.pitch, turn.pitch);
  });
  const endDrag = (ev) => {
    if (drag && !drag.moved) {
      if (pointFn) {
        const hit = hitAt(ev);
        if (hit) pointFn(hit); // a click on the scan: that point of its surface
      } else pick(ev); // a tap or click: show that region's numbers
    }
    drag = null;
  };
  canvas.addEventListener("pointerup", endDrag);
  canvas.addEventListener("pointercancel", () => (drag = null));
  canvas.addEventListener("pointerleave", () => !drag && pickFn?.(-1));
  canvas.addEventListener("dblclick", () => resetView());
  function resetView() {
    yaw = 0;
    pitch = 0;
  }

  let frameFn = null;
  let disposed = false;
  function frame(now) {
    if (disposed) return;
    frameFn?.(now);
    let moving = false;
    for (let i = 0; i < shape.length; i++) {
      const d = target[i] - shape[i];
      if (Math.abs(d) > 1e-4) {
        shape[i] += d * 0.2;
        moving = true;
      }
    }
    if (moving) writeShape();
    group.rotation.set(pitch, yaw, 0);
    renderer.render(scene, camera);
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);

  return {
    setShape,
    setColours,
    resetView,
    onFrame: (fn) => (frameFn = fn),
    onPick: (fn) => (pickFn = fn),
    onPoint: (fn) => (pointFn = fn),
    setOverlay,
    getTurn: () => ({ yaw, pitch }),
    setTurn(to) {
      if (drag) return; // being dragged right now: the hand leads
      yaw = clamp(to.yaw, -turn.yaw, turn.yaw);
      pitch = clamp(to.pitch, -turn.pitch, turn.pitch);
    },
    THREE,
    regionCount: regions.length,
    dispose() {
      disposed = true;
      observer.disconnect();
      renderer.dispose();
    },
  };
}

function triNormal(p, a, b, c) {
  const u = [p[3 * b] - p[3 * a], p[3 * b + 1] - p[3 * a + 1], p[3 * b + 2] - p[3 * a + 2]];
  const v = [p[3 * c] - p[3 * a], p[3 * c + 1] - p[3 * a + 1], p[3 * c + 2] - p[3 * a + 2]];
  return [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
}
