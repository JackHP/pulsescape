// Not a test: a measurement used to choose the beat check's thresholds
// (web/phone/pulseface.js, clearAbove). Run it by hand:
//   node tests/calib_beatcheck.mjs [runs]
// It feeds the pulse view (a) camera noise only and (b) a simulated pulse,
// many times over, and prints the "repeats itself" scores by how long a
// stretch the check had to go on. The thresholds must sit above what noise
// reaches and below what a pulse reaches.
import { FS } from "../web/phone/magnify.js";
import { PulseFace, clearAbove } from "../web/phone/pulseface.js";

function rng(seed) {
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
const BLOOD = [0.33, 0.77, 0.53].map((v) => v / ((0.33 + 0.77 + 0.53) / 3));
const SKIN = [190, 130, 110];
const runs = Number(process.argv[2] ?? 300);
const SECONDS = 40;

/** One run: scores as [framesJudged, score] at every check, and when the beat was first called clear. */
function run(seed, pulse, noise, bpm) {
  const r = rng(seed);
  const pf = new PulseFace(3, 1);
  let phase = 0;
  const scores = [];
  let firstClear = null;
  let lastJudgedAt = -1;
  for (let i = 0; i < SECONDS * FS; i++) {
    const t = i / FS;
    const hz = (bpm / 60) * (1 + 0.08 * Math.sin(2 * Math.PI * 0.25 * t) + 0.03 * Math.sin(2 * Math.PI * 0.03 * t));
    phase += (2 * Math.PI * hz) / FS;
    const wave = Math.sin(phase) + 0.3 * Math.sin(2 * phase + 1);
    const area = () => {
      const c = SKIN.map((v, j) => v * (1 - pulse * wave * BLOOD[j]) * (1 + noise * gauss(r)));
      return { r: c[0], g: c[1], b: c[2], count: 1000 };
    };
    const view = pf.update([area(), area(), area()], [area()]);
    if (!view) continue;
    if (pf.beat.sinceCheck === 0 && pf.beat.judged > 0 && i !== lastJudgedAt) {
      scores.push([pf.beat.judged, pf.beat.score]);
      lastJudgedAt = i;
    }
    if (view.clear && firstClear === null) firstClear = t;
  }
  return { scores, firstClear };
}

const pct = (a, p) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))] : NaN; };
const lengths = [4, 5, 6, 7, 8, 9, 10];
function table(label, pulse, noise, bpmOf) {
  const by = new Map(lengths.map((s) => [s, []]));
  const first = [];
  let starts = 0;
  for (let k = 0; k < runs; k++) {
    const { scores, firstClear } = run(1000 + k, pulse, noise, bpmOf(k));
    for (const [judged, score] of scores) {
      const s = Math.min(10, Math.floor(judged / FS));
      if (judged < 10 * FS || by.get(10).length < 40 * runs) by.get(s)?.push(score);
    }
    if (firstClear !== null) { first.push(firstClear); starts++; }
  }
  console.log(`\n${label} (${runs} runs of ${SECONDS} s)`);
  console.log("  stretch  needed   score: median   90%    99%   max");
  for (const s of lengths) {
    const v = by.get(s);
    console.log(`   ${String(s).padStart(2)} s    ${clearAbove(s * FS).toFixed(2)}          ${pct(v, 0.5).toFixed(2)}    ${pct(v, 0.9).toFixed(2)}   ${pct(v, 0.99).toFixed(2)}   ${Math.max(...v).toFixed(2)}`);
  }
  console.log(`  called a heartbeat in ${starts} of ${runs} runs` + (first.length ? `; first at: median ${pct(first, 0.5).toFixed(1)} s, 90% by ${pct(first, 0.9).toFixed(1)} s, latest ${Math.max(...first).toFixed(1)} s` : ""));
}
table("camera noise only, strong (0.2% per colour)", 0, 0.002, () => 72);
table("camera noise only, usual (0.06%)", 0, 0.0006, () => 72);
table("pulse 0.15%, usual noise, 50-110 BPM", 0.0015, 0.0006, (k) => 50 + (k % 7) * 10);
table("faint pulse 0.07%, usual noise, 50-110 BPM", 0.0007, 0.0006, (k) => 50 + (k % 7) * 10);
table("pulse 0.15%, 45 BPM (slow heart)", 0.0015, 0.0006, () => 45);
