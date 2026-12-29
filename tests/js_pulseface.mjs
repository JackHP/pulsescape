// Node checks for web/phone/pulseface.js (run by tests/test_pulseface.py).
// Simulates a face (three patches + small regions with a KNOWN pulse
// strength each, camera noise, a heart rate that wanders) and prints one
// JSON line of measurements; the Python test judges them.
import { readFileSync } from "node:fs";
import { FS } from "../web/phone/magnify.js";
import { parseRegions } from "../web/phone/regions.js";
import {
  CLEAR_ABOVE, DEFAULT_GAIN, PulseFace, balancedTint, buildMesh, sideStrengths, vertexOpacity,
} from "../web/phone/pulseface.js";

// --- a small simulated face ----------------------------------------------------------------

function rng(seed) { // repeatable random numbers 0..1 ("mulberry32")
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const gauss = (r) => Math.sqrt(-2 * Math.log(r() + 1e-12)) * Math.cos(2 * Math.PI * r());
const BLOOD = [0.33, 0.77, 0.53].map((v) => v / ((0.33 + 0.77 + 0.53) / 3)); // green darkens most
const SKIN = [190, 130, 110];
const PULSE = 0.0015; // 0.15% more blood at the peak: (r + b) / 2 - g swings ~0.09%
const PATCH_NOISE = 0.0006; // per colour channel, per frame: patches clearly above their noise
const REGION_NOISE = 0.0027; // regions buried in theirs (noise ~2x the pulse within the filter's band)

const N = 24; // regions: even = subject's right, odd = left
const SIDES = Array.from({ length: N }, (_, i) => ({ side: i % 2 === 0 ? "right" : "left" }));

/**
 * Run `seconds` of face. `strength(i, t)` = region i's true pulse strength;
 * `tweak(kind, i, t, colour)` may change an area's colour (kind "patch" or
 * "region"); `face(t)` false = no face in that frame. Returns one record
 * per frame: { t, wave, view } (view = PulseFace.update's result).
 */
function simulate({ seed = 1, seconds = 60, bpm = 72, pulse = PULSE, patchNoise = PATCH_NOISE,
                    regionNoise = REGION_NOISE, strength = () => 1, tweak = null, face = () => true, bob = 0 }) {
  const r = rng(seed);
  const pf = new PulseFace(3, N);
  let phase = 0;
  const frames = [];
  for (let i = 0; i < seconds * FS; i++) {
    const t = i / FS;
    // A real heart rate breathes (+-8% every 4 s) and drifts.
    const hz = (bpm / 60) * (1 + 0.08 * Math.sin(2 * Math.PI * 0.25 * t) + 0.03 * Math.sin(2 * Math.PI * 0.03 * t));
    phase += (2 * Math.PI * hz) / FS;
    const wave = Math.sin(phase) + 0.3 * Math.sin(2 * phase + 1); // +1 = most blood
    const bright = 1 + bob * Math.sin(2 * Math.PI * 1.5 * t);
    const area = (kind, k, amount, noise) => {
      let c = SKIN.map((v, j) => v * bright * (1 - pulse * amount * wave * BLOOD[j]) * (1 + noise * gauss(r)));
      if (tweak) c = tweak(kind, k, t, c, r) ?? c;
      return { r: c[0], g: c[1], b: c[2], count: 1000 };
    };
    const patches = [0, 1, 2].map((k) => area("patch", k, 1, patchNoise));
    const regions = SIDES.map((_, k) => area("region", k, strength(k, t), regionNoise));
    const view = face(t) ? pf.update(patches, regions) : pf.update(null, null);
    frames.push({ t, wave, view });
  }
  return frames;
}

const mean = (a) => a.reduce((s, v) => s + v, 0) / a.length;
const sd = (a) => Math.sqrt(mean(a.map((v) => (v - mean(a)) ** 2)));
const last = (frames) => frames[frames.length - 1].view;
const at = (frames, t) => frames[Math.round(t * FS)].view;
const side = (view, which, key = "strengths") => mean([...view[key]].filter((_, i) => SIDES[i].side === which));

/** How well `values` follow the true wave: best correlation over shifts of -0.3..+0.3 s. */
function inStep(frames, pick, from) {
  const rows = frames.filter((f) => f.t >= from && f.view);
  let best = -1;
  for (let lag = -9; lag <= 9; lag++) {
    let sxy = 0, sxx = 0, syy = 0;
    const xs = rows.map((f) => pick(f.view));
    const mx = mean(xs);
    for (let i = Math.max(0, lag); i < rows.length + Math.min(0, lag); i++) {
      const x = xs[i] - mx, y = rows[i - lag].wave;
      sxy += x * y; sxx += x * x; syy += y * y;
    }
    best = Math.max(best, sxy / Math.sqrt(sxx * syy));
  }
  return best;
}

const out = {};

// --- A. the right side pulses fully, the left half as much (a "cooled" side) ----------------
{
  const truth = (i) => (i === 0 ? 0 : i === 2 ? 2 : i % 2 === 0 ? 1 : 0.5); // also one dead region, one double
  const frames = simulate({ seconds: 70, strength: truth });
  const v = last(frames);
  const others = (which) => mean([...v.strengths].filter((_, i) => i > 2 && SIDES[i].side === which));
  const shown = frames.filter((f) => f.view && f.view.steady > 0);
  const lateRef = frames.filter((f) => f.t > 40).map((f) => f.view);
  out.known = {
    firstShownAt: shown[0].t,
    nullsAtStart: frames.findIndex((f) => f.view),
    right: others("right"), left: others("left"), dead: v.strengths[0], double: v.strengths[2],
    meanError: mean([...v.errors]),
    sides: sideStrengths(v, SIDES),
    refInStep: inStep(frames, (w) => w.ref, 20),
    levelInStep: inStep(frames, (w) => w.levels[4], 20),
    // The flush goes from ~0 (your face as it is) up to ~2 x the beat's size x the strength.
    levelMin: Math.min(...lateRef.map((w) => w.levels[4])),
    levelMaxOverAmp: Math.max(...lateRef.map((w) => w.levels[4] / (2 * w.amp * w.strengths[4]))),
    amp: v.amp,
    // What the regions are drawn with at the first shown frame.
    earlyStrengths: [...shown[0].view.strengths],
  };
}

// --- B. is the "+/-" honest? Compare it with the scatter over many runs ---------------------
{
  const rightSide = [], claimed = [], oneRegion = [], oneClaimed = [];
  for (let seed = 1; seed <= 30; seed++) {
    const v = last(simulate({ seed: 100 + seed, seconds: 60, bpm: 58 + seed }));
    const s = sideStrengths(v, SIDES);
    rightSide.push(s.right.strength); claimed.push(s.right.error);
    oneRegion.push(v.own[5]); oneClaimed.push(v.errors[5]);
  }
  out.errorBars = {
    sideScatter: sd(rightSide), sideClaimed: mean(claimed), sideMean: mean(rightSide),
    regionScatter: sd(oneRegion), regionClaimed: mean(oneClaimed),
  };
}

// --- C. cooling: the left side's pulse drops to 40% at 40 s ----------------------------------
{
  const frames = simulate({ seconds: 110, strength: (i, t) => (i % 2 === 1 && t >= 40 ? 0.4 : 1) });
  out.cooling = {
    before: side(at(frames, 39.9), "left"), after10s: side(at(frames, 50), "left"),
    after30s: side(at(frames, 70), "left"), after60s: side(at(frames, 100), "left"),
    rightAfter60s: side(at(frames, 100), "right"),
    sides: sideStrengths(last(frames), SIDES),
  };
}

// --- D. one patch goes wild (a hand over a cheek): the beat must survive ---------------------
{
  const tweak = (kind, k, t, c, r) => (kind === "patch" && k === 1 && t >= 25 ? c.map((v) => v * (1 + 0.05 * gauss(r))) : null);
  const frames = simulate({ seconds: 60, tweak });
  const late = frames.filter((f) => f.t > 30);
  out.wildPatch = {
    refInStep: inStep(frames, (w) => w.ref, 30),
    shownFraction: mean(late.map((f) => (f.view.steady > 0.99 ? 1 : 0))),
    right: side(last(frames), "right"),
  };
}

// --- E. the whole head moves at 30 s (every colour jumps): pause, then carry on --------------
{
  const jump = [1.1, 1.0, 1.0]; // redder by 10%: far beyond a pulse
  const frames = simulate({ seconds: 60, tweak: (kind, k, t, c) => (t >= 30 ? c.map((v, j) => v * jump[j]) : null) });
  const after = frames.filter((f) => f.t >= 30);
  out.headMove = {
    steadyJustBefore: at(frames, 29.9).steady,
    pausedWithin: after.find((f) => f.view.steady === 0).t - 30,
    maxLevelWhileJumping: Math.max(...after.filter((f) => f.t > 30.2 && f.t < 31).map((f) => Math.max(...f.view.levels))),
    backAfter: after.find((f) => f.t > 30.5 && f.view.steady > 0.99).t - 30,
    rightBefore: side(at(frames, 29.9), "right"), rightAfter: side(at(frames, 45), "right"),
    typicalLevel: 2 * at(frames, 29.9).amp,
  };
}

// --- F. an ice pack covers region 4 at 30 s: other colour, no pulse --------------------------
{
  const pack = [120, 150, 220]; // a blue gel pack
  const tweak = (kind, k, t, c, r) => (kind === "region" && k === 4 && t >= 30 ? pack.map((v) => v * (1 + REGION_NOISE * gauss(r))) : null);
  const frames = simulate({ seconds: 80, tweak });
  const firstSecond = frames.filter((f) => f.t >= 30.1 && f.t < 31);
  out.covered = {
    before: at(frames, 29.9).strengths[4],
    drawnInFirstSecond: Math.max(...firstSecond.map((f) => f.view.levels[4])),
    knownInFirstSecond: Math.max(...firstSecond.map((f) => f.view.known[4])),
    after10s: at(frames, 40).strengths[4], after30s: at(frames, 60).strengths[4],
    neighbourAfter: at(frames, 60).strengths[6],
  };
}

// --- F2. a region far too noisy to measure (as ~15 small edge regions are on real sessions) ---
{
  const tweak = (kind, k, t, c, r) => (kind === "region" && k === 6 ? c.map((v) => v * (1 + 0.02 * gauss(r))) : null);
  const frames = simulate({ seconds: 70, tweak, strength: (i) => (i === 6 ? 0 : 1) }); // (it has no pulse at all, in fact)
  const late = frames.filter((f) => f.t > 40).map((f) => f.view);
  out.tooNoisy = {
    error: mean(late.map((v) => v.errors[6])), everKnown: late.some((v) => v.known[6] === 1),
    ownScatter: sd(late.map((v) => v.own[6])),
    // What is drawn stays close to the face's typical strength instead of following its own wild number.
    worstOffCentre: Math.max(...late.map((v) => Math.abs(v.strengths[6] - v.centre))),
    drawnFraction: mean(late.map((v) => (v.levels[6] > 0 || v.ref + v.amp <= 0 ? 1 : 0))),
    centre: mean(late.map((v) => v.centre)),
  };
}

// --- F3. a hand over four regions from 30 s: skin with a pulse of its own (60% as strong), 20% brighter ---
{
  const HAND = [4, 6, 8, 10]; // right-side regions
  const hand = (until) => ({
    strength: (i, t) => (HAND.includes(i) && t >= 30 && t < until ? 0.6 : 1),
    tweak: (kind, k, t, c) => (kind === "region" && HAND.includes(k) && t >= 30 && t < until ? c.map((v) => v * 1.2) : null),
  });
  // What is drawn on the hand (average of its regions), compared with untouched regions in the same frame.
  const FACE = [12, 14, 16, 18];
  const over = (v, idx, key) => mean(idx.map((i) => v[key][i]));
  const ratio = (v) => (over(v, FACE, "levels") > 0 ? over(v, HAND, "levels") / over(v, FACE, "levels") : null);
  const drawn = (frames, t) => ratio(at(frames, t));
  const drawnMax = (frames, from, to) => Math.max(...frames.filter((f) => f.t >= from && f.t < to && ratio(f.view) !== null).map((f) => ratio(f.view)));
  const firstTime = (frames, from, test) => frames.find((f) => f.t >= from && f.view && test(f.view))?.t - from;

  const brief = simulate({ seconds: 80, ...hand(50) }); // hand on for 20 s
  out.hand = {
    markedAfter: firstTime(brief, 30, (v) => v.changed[4] === 1),
    changedCount: at(brief, 45).changedCount, othersChanged: [...at(brief, 45).changed].some((c, i) => c && !HAND.includes(i)),
    drawnRightAfter: drawnMax(brief, 30.7, 32), // the cheek's old strength must not be shown on the hand
    drawnAfter18s: drawn(brief, 48), ownAfter18s: over(at(brief, 48), HAND, "own"),
    countedRegions: sideStrengths(at(brief, 45), SIDES).right.regions, // 12 on that side, 4 under the hand
    rightSideDuring: sideStrengths(at(brief, 45), SIDES).right.strength,
    unmarkedAfter: firstTime(brief, 50, (v) => v.changed[4] === 0),
    drawnRightAfterRemoval: drawnMax(brief, 50.7, 52), // ...nor the hand's on the cheek
    drawnAtEnd: drawn(brief, 79), countedAtEnd: sideStrengths(at(brief, 79), SIDES).right.regions,
  };
  const stays = simulate({ seconds: 80, ...hand(Infinity) }); // hand stays
  out.handStays = {
    stillMarkedAt55: at(stays, 55).changed[4], markedAt65: at(stays, 65).changed[4],
    countedAt55: sideStrengths(at(stays, 55), SIDES).right.regions, countedAt70: sideStrengths(at(stays, 70), SIDES).right.regions,
    ownAt70: over(at(stays, 70), HAND, "own"), drawnAt59: drawn(stays, 59), drawnAt62: drawn(stays, 62),
  };
  // The ice pack of F again (other colour, no pulse): marked, and never drawn.
  const pack = [120, 150, 220];
  const packed = simulate({ seconds: 80, strength: (i, t) => (i === 4 && t >= 30 ? 0 : 1),
    tweak: (kind, k, t, c, r) => (kind === "region" && k === 4 && t >= 30 ? pack.map((v) => v * (1 + REGION_NOISE * gauss(r))) : null) });
  out.pack = {
    marked: at(packed, 40).changed[4],
    drawnWhileMarked: Math.max(...packed.filter((f) => f.t >= 30.7 && f.t < 59 && f.view.levels[12] > 0).map((f) => f.view.levels[4] / f.view.levels[12])),
    drawnOnceAccepted: Math.max(...packed.filter((f) => f.t >= 62 && f.view.levels[12] > 0).map((f) => f.view.levels[4] / f.view.levels[12])),
    typicalWhileMarked: mean(packed.filter((f) => f.t >= 33 && f.t < 59 && f.view.levels[12] > 0).map((f) => f.view.levels[4] / f.view.levels[12])),
  };
  // The camera's exposure steps up 15% for the whole face: not a covering.
  const exposure = simulate({ seconds: 60, tweak: (kind, k, t, c) => (t >= 30 ? c.map((v) => v * 1.15) : null) });
  out.exposureStep = { everChanged: exposure.some((f) => f.view?.changedCount > 0) };
  // A shadow flits over one region for 0.3 s: not a covering either.
  const shadow = simulate({ seconds: 60, tweak: (kind, k, t, c) => (kind === "region" && k === 4 && t >= 30 && t < 30.3 ? c.map((v) => v * 0.8) : null) });
  out.briefShadow = { everChanged: shadow.some((f) => f.view?.changedCount > 0) };
}

// --- G. no pulse at all: nothing may be shown -------------------------------------------------
{
  const quiet = (frames) => ({
    everClear: frames.some((f) => f.view?.clear),
    maxLevel: Math.max(...frames.filter((f) => f.view).map((f) => Math.max(...f.view.levels))),
    maxScore: Math.max(...frames.filter((f) => f.view).map((f) => f.view.score)),
  });
  out.noiseOnly = quiet(simulate({ seconds: 90, pulse: 0, patchNoise: 0.002 }));
  out.brightnessBob = quiet(simulate({ seconds: 60, pulse: 0, bob: 0.02 })); // a 2% flicker at 90 per minute
  out.clearAbove = CLEAR_ABOVE;
}

// --- G2. how soon is a heartbeat shown, and how complete is the picture then? ------------------
{
  const starts = [];
  for (let seed = 1; seed <= 12; seed++) {
    const frames = simulate({ seed: 300 + seed, seconds: 20, bpm: 55 + 5 * seed });
    const first = frames.find((f) => f.view?.clear);
    // one second after the first "yes": the strongest flush of that second, as a share of what it is at 18-20 s
    const peak = (from, to) => Math.max(...frames.filter((f) => f.view && f.t >= from && f.t < to).map((f) => mean([...f.view.levels])));
    starts.push({ at: first ? first.t : null, early: first ? peak(first.t + 0.5, first.t + 1.5) / peak(18, 20) : 0 });
  }
  // ...and noise must still not pass, however short the stretch judged (30 more runs).
  let noiseCalls = 0;
  for (let seed = 1; seed <= 30; seed++) {
    if (simulate({ seed: 500 + seed, seconds: 30, pulse: 0, patchNoise: 0.002 }).some((f) => f.view?.clear)) noiseCalls++;
  }
  out.quickStart = { at: starts.map((s) => s.at), early: starts.map((s) => s.early), noiseCalls };
}

// --- H. the face goes away -----------------------------------------------------------------------
{
  const strength = (i) => (i % 2 === 1 ? 0.5 : 1);
  const short = simulate({ seconds: 50, strength, face: (t) => t < 40 || t >= 41 }); // away 1 s
  const long = simulate({ seconds: 56, strength, face: (t) => t < 40 || t >= 46 }); // away 6 s
  const firstBack = (frames, t0) => frames.find((f) => f.t >= t0 && f.view);
  out.faceAway = {
    nullWhileAway: at(short, 40.5) === null && at(long, 43) === null,
    shortBackAfter: firstBack(short, 41).t - 41, shortLeft: side(firstBack(short, 41).view, "left"),
    longBackAfter: firstBack(long, 46).t - 46, longLeft: side(firstBack(long, 46).view, "left"),
    longClearOnReturn: firstBack(long, 46).view.clear, longLevelOnReturn: Math.max(...firstBack(long, 46).view.levels),
  };
  // A long time without a face (20 s of frames): what was learned is dropped once, not on every frame.
  const pf = new PulseFace(3, N);
  let forgets = 0;
  const forget = pf.forget.bind(pf);
  pf.forget = () => { forgets++; forget(); };
  for (let i = 0; i < 20 * FS; i++) pf.update(null, null);
  out.faceAway.forgetsWhileAway = forgets;
}

// --- the mesh (real regions.json) ----------------------------------------------------------------
{
  const regions = parseRegions(JSON.parse(readFileSync(new URL("../shared/regions.json", import.meta.url), "utf8")));
  const mesh = buildMesh(regions);
  const inner = [...mesh.feather].filter((f) => f === 1).length;
  const rimValue = Math.min(...mesh.feather);
  const flat = vertexOpacity(mesh, new Float32Array(regions.length).fill(0.001), 100);
  const huge = vertexOpacity(mesh, new Float32Array(regions.length).fill(1), 100);
  // Only the first region lit: which vertices light up?
  const one = new Float32Array(regions.length);
  one[0] = 0.001;
  const lit = vertexOpacity(mesh, one, 100);
  const first = new Set(regions[0].triangles.flat());
  out.mesh = {
    regions: regions.length, sides: [...new Set(regions.map((r) => r.side))].sort(),
    vertices: mesh.landmarks.length, triangles: mesh.indices.length / 3,
    maxIndex: Math.max(...mesh.indices), inner, rim: mesh.landmarks.length - inner,
    rimValue, feathers: [...new Set(mesh.feather)].sort(),
    flatInner: [...new Set([...flat].filter((_, v) => mesh.feather[v] === 1).map((a) => +a.toFixed(6)))],
    flatRim: [...new Set([...flat].filter((_, v) => mesh.feather[v] < 1).map((a) => +a.toFixed(6)))],
    cap: Math.max(...huge),
    litOutsideRegion: [...lit].some((a, v) => a > 0 && !first.has(mesh.landmarks[v])),
    litInside: [...lit].filter((a) => a > 0).length,
  };
}

// --- the tint: does it leave (r + b) / 2 - g of the screen's light alone? ------------------------
{
  const light = (v) => Math.pow(v / 255, 2.2);
  // Change of the screen's (r + b) / 2 - g light when `tint` is blended over `skin` at opacity a.
  const imbalance = (skin, tint, a) => {
    const lost = skin.map((v, j) => light(v) - light((1 - a) * v + a * tint[j]));
    return (lost[0] + lost[2]) / 2 - lost[1];
  };
  out.tint = [[190, 130, 110], [245, 215, 200], [90, 60, 45], [220, 170, 150], [150, 110, 80]].map((skin) => {
    const tint = balancedTint(skin);
    return {
      skin, tint,
      shown: skin.map((v, j) => 0.7 * v + 0.3 * tint[j]), // the skin with the flush at 30%
      worstBalanced: Math.max(...[0.05, 0.15, 0.3, 0.45].map((a) => Math.abs(imbalance(skin, tint, a)) / a)),
      bloodRed: Math.max(...[0.05, 0.15, 0.3, 0.45].map((a) => Math.abs(imbalance(skin, [150, 0, 25], a)) / a)),
    };
  });
  out.defaultGain = DEFAULT_GAIN;
}

console.log(JSON.stringify(out));
