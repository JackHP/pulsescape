// Node checks for web/phone/magnify.js (run by tests/test_magnify_phone.py).
// Prints one JSON line of measurements; the Python test judges them.
import { RegionMagnifier, FS } from "../web/phone/magnify.js";

const n = 4;
const seconds = 20;
const bpm = 72;
const pulse = 0.003; // 0.3% more blood at the peak
const blood = [0.33, 0.77, 0.53].map((v) => v / ((0.33 + 0.77 + 0.53) / 3)); // green darkens most
const skin = [190, 130, 110];

function frameStats(i, { withPulse = true, bob = 0 } = {}) {
  const t = i / FS;
  const wave = withPulse ? Math.sin(2 * Math.PI * (bpm / 60) * t) : 0; // +1 = most blood
  const bright = 1 + 0.05 * Math.sin(2 * Math.PI * 0.05 * t) + bob * Math.sin(2 * Math.PI * 1.5 * t);
  return Array.from({ length: n }, () => {
    const [r, g, b] = skin.map((c, k) => c * bright * (1 - pulse * wave * blood[k]));
    return { r, g, b, count: 800 };
  });
}

function run(opts) {
  const m = new RegionMagnifier(n);
  const out = [];
  let nullsAtStart = 0;
  for (let i = 0; i < seconds * FS; i++) {
    const p = m.update(frameStats(i, opts));
    if (p === null) nullsAtStart++;
    else out.push({ i, v: p[0] });
  }
  const late = out.filter((o) => o.i > 8 * FS); // after the filter has settled
  const amp = Math.sqrt(2 * late.reduce((s, o) => s + o.v * o.v, 0) / late.length);
  // In step with the pulse? Best correlation over shifts of -0.5..+0.5 s (a live filter shifts timing a little).
  let best = { r: -1, lagMs: 0 };
  for (let lag = -15; lag <= 15; lag++) {
    let sxy = 0, sxx = 0, syy = 0;
    for (const o of late) {
      const w = Math.sin(2 * Math.PI * (bpm / 60) * ((o.i - lag) / FS));
      sxy += o.v * w; sxx += o.v * o.v; syy += w * w;
    }
    const r = sxy / Math.sqrt(sxx * syy);
    if (r > best.r) best = { r, lagMs: (lag * 1000) / FS };
  }
  return { nullsAtStart, amp, corr: best.r, lagMs: best.lagMs };
}

const m = new RegionMagnifier(n);
for (let i = 0; i < 100; i++) m.update(frameStats(i));
for (let i = 0; i < 16; i++) m.update([]); // face lost 0.5 s+: starts again
const afterLoss = m.update(frameStats(200));

console.log(JSON.stringify({
  pulse: run({}),
  noPulseWithBob: run({ withPulse: false, bob: 0.02 }), // a 2% brightness bob at 90 BPM, no pulse
  pulseWithBob: run({ bob: 0.02 }),
  afterLossIsNull: afterLoss === null,
}));
