// The recorder band: the pulse traces on one strip, like a paper chart recorder.
//
// Time runs to the right and "now" is the right-hand edge; what was measured
// longer ago has moved further left. Every trace has its own lane, but all of
// them share ONE time axis and ONE height scale, so a taller wave in one lane
// really is a stronger pulse than a flatter wave in another, and a bump that
// lines up vertically really happened at the same moment.
//
//   top lane      events: small striped flags with a few words (a watch
//                 reading typed in, the face lost), at the moment they happened
//   middle lanes  the traces, one ink for all
//   bottom lane   the seconds
//
// The height scale follows the signal: it grows quickly when a wave gets
// bigger (so nothing is cut off) and shrinks slowly (so the picture does not
// "breathe" with every update). The scale in force is written in the corner.
//
// The drawing is a fixed size (the page scales its whole stage), so nothing
// here ever changes the layout.

const W = 1848; // the band's size in the stage's own pixels
const H = 170;
const LEFT = 170; // room for the lane names
const RIGHT = 60;
const TOP = 26; // the events lane
const BOTTOM = 30; // the seconds lane
const DPR = 2; // drawn at twice the size, so it stays sharp when the stage is scaled up

const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

/**
 * el: the band's element (it gets a canvas, the lane names and the scale's label).
 * lanes: the traces' names, top to bottom. seconds: how much time the strip shows.
 * Returns { draw(frame), readInk() }.
 */
export function createRecorder(el, { lanes, seconds = 10 }) {
  const canvas = Object.assign(document.createElement("canvas"), { width: W * DPR, height: H * DPR });
  canvas.style.cssText = "width:100%; height:100%; display:block;";
  canvas.setAttribute("aria-label", `The pulse traces of the last ${seconds} seconds`);
  el.append(canvas);
  const laneH = (H - TOP - BOTTOM) / lanes.length;
  for (const [k, name] of lanes.entries()) {
    const label = Object.assign(document.createElement("span"), { className: "engraved", textContent: name });
    label.style.cssText = `position:absolute; left:16px; top:${TOP + (k + 0.5) * laneH - 8}px;`;
    el.append(label);
  }
  const unit = Object.assign(document.createElement("span"), { className: "engraved" });
  unit.style.cssText = "position:absolute; right:14px; top:6px; color:var(--old); text-transform:none;";
  el.append(unit);

  let ink = {};
  const readInk = () => {
    ink = { figure: css("--figure"), engrave: css("--engrave"), old: css("--old"), label: css("--label"), brass: css("--brass") };
  };
  readInk();
  let scale = null; // % of brightness that half a lane's height stands for

  /**
   * Draw one moment.
   *   waves   one array of samples per lane (the newest sample last), or null for an empty lane;
   *           the values are "% of the skin's brightness", as the server sends them
   *   fs      samples per second
   *   age     seconds since the newest sample was measured (the strip keeps moving between updates)
   *   old     what is shown is no longer live: drawn in the dim ink, no metronome
   *   events  [{ age, text }]: what happened, and how many seconds ago
   */
  function draw({ waves = [], fs = 30, age = 0, old = false, events = [] } = {}) {
    const g = canvas.getContext("2d");
    g.setTransform(DPR, 0, 0, DPR, 0, 0);
    g.clearRect(0, 0, W, H);
    const x0 = LEFT;
    const x1 = W - RIGHT;
    const perS = (x1 - x0) / seconds;

    // the fine grid: a hairline every second, and each lane's own zero line
    g.lineWidth = 1;
    g.strokeStyle = ink.engrave;
    g.globalAlpha = 0.55;
    g.beginPath();
    for (let s = 0; s <= seconds; s++) {
      const x = Math.round(x1 - s * perS) + 0.5;
      g.moveTo(x, TOP);
      g.lineTo(x, H - BOTTOM + 6);
    }
    for (let k = 0; k < lanes.length; k++) {
      const y = Math.round(TOP + (k + 0.5) * laneH) + 0.5;
      g.moveTo(x0, y);
      g.lineTo(x1, y);
    }
    g.stroke();
    g.globalAlpha = 1;

    // the seconds
    g.fillStyle = ink.old;
    g.font = '500 14px "Archivo", sans-serif';
    g.textAlign = "center";
    for (let s = 2; s <= seconds; s += 2) g.fillText(`${s} s`, x1 - s * perS, H - 8);
    g.fillText("now", x1, H - 8);

    // one height scale for all lanes: up fast, down slowly
    let peak = 0;
    for (const wave of waves) for (const v of wave ?? []) peak = Math.max(peak, Math.abs(v));
    if (peak > 0) {
      const target = Math.max(peak * 1.15, 0.02);
      scale = scale == null ? target : scale + (target - scale) * (target > scale ? 0.3 : 0.03);
    }
    const text = scale == null ? "" : `± ${scale.toFixed(scale < 0.1 ? 2 : 1)} %`;
    if (unit.textContent !== text) unit.textContent = text;

    // the traces
    g.save();
    g.beginPath();
    g.rect(x0, TOP, x1 - x0 + 6, H - TOP - BOTTOM);
    g.clip(); // samples older than the strip is long are simply off its left edge
    g.strokeStyle = old ? ink.old : ink.figure;
    g.lineWidth = 1.4;
    g.lineJoin = "round";
    let dot = null;
    waves.forEach((wave, k) => {
      if (!wave?.length || scale == null) return;
      const mid = TOP + (k + 0.5) * laneH;
      const n = wave.length;
      g.beginPath();
      for (let i = 0; i < n; i++) {
        const secondsAgo = (n - 1 - i) / fs + age;
        const x = x1 - secondsAgo * perS;
        const y = mid - (wave[i] / scale) * (laneH / 2 - 3);
        if (i === 0) g.moveTo(x, y);
        else g.lineTo(x, y);
        if (i === n - 1 && k === lanes.length - 1) dot = [x, y];
      }
      g.stroke();
    });
    // the metronome: a brass dot riding the newest point of the last lane (the whole face)
    if (dot && !old) {
      g.fillStyle = ink.brass;
      g.beginPath();
      g.arc(dot[0], dot[1], 4, 0, 2 * Math.PI);
      g.fill();
    }
    g.restore();

    // events: a small striped flag and a few words, and a hairline down through the lanes
    g.textAlign = "left";
    g.font = '600 14px "Archivo", sans-serif';
    for (const e of events) {
      if (!(e.age >= 0 && e.age <= seconds)) continue;
      const x = Math.round(x1 - e.age * perS);
      g.save();
      g.beginPath();
      g.rect(x, 7, 14, 13);
      g.clip();
      g.strokeStyle = ink.figure;
      g.lineWidth = 3;
      for (let d = -20; d < 30; d += 7) {
        g.beginPath();
        g.moveTo(x + d, 22);
        g.lineTo(x + d + 16, 6);
        g.stroke();
      }
      g.restore();
      g.fillStyle = ink.figure;
      g.fillText(e.text, x + 20, 18);
      g.strokeStyle = ink.label;
      g.lineWidth = 1;
      g.globalAlpha = 0.6;
      g.beginPath();
      g.moveTo(x + 0.5, 22);
      g.lineTo(x + 0.5, H - BOTTOM);
      g.stroke();
      g.globalAlpha = 1;
    }
  }

  return { draw, readInk, seconds };
}
