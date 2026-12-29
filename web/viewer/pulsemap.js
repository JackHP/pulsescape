// Pulse map panel: the 3D face, view buttons, legend, status line, left/right
// summary and baseline controls.
//
// Speaks the messages of docs/phase2-contracts.md section 5: viewer.js hands
// over "map" and "baselines" messages; this sends "save_baseline" and
// "use_baseline". Old maps are treated like the page's other results: dimmed
// with the reason ("last map shown, not live") and cleared on a new source.

import {
  VIEWS, LOW_CONFIDENCE, LOW_CONFIDENCE_RGB, NOT_MEASURED_RGB, FADE,
  FLUSH, createFace3D, isWeak, mapContext, meanBeat, mix, parseObj, pumpAt, regionColours, rgbCss,
  scaleGradientCss, slowPhase, staleMapText, symmetrySummary, valueToT, viewRange,
} from "./face3d.js";
import { regionPaint } from "./scanface.js";
import { createScanPanel } from "./scanpanel.js";

const $ = (id) => document.getElementById(id);
const MAP_WATCHDOG_S = 4; // maps come about once a second
const SPEEDS_S = [2, 8]; // seconds per slowed-down heartbeat
const REAL_SPEED = 0; // "period" of the real speed: one beat takes as long as it does at the estimated rate
const MOVING = ["animation", "flush"]; // the views that play the heartbeat
const NAME_RULE = /^[A-Za-z0-9][A-Za-z0-9 _-]{0,39}$/; // the server's rule (baseline names become file names)
const finite = (v) => typeof v === "number" && Number.isFinite(v);
const signed = (v, d = 0) => `${v > 0 ? "+" : v < 0 ? "−" : ""}${Math.abs(v).toFixed(d)}`;

export function createPulseMap({ send, params = new URLSearchParams() }) {
  let face = null; // the 3D face (stays null if WebGL is missing)
  let scan = null; // the "Shape" controls: the mask or a 3D scan of your own face (scanpanel.js)
  let regions = []; // shared/regions.json, file order
  let ids = [];
  let map = null; // latest "map" message
  let ctx = mapContext(null);
  let range = viewRange("strength", null);
  let lastMapAt = 0;
  let stale = false;
  let view = startView();
  // Seconds per shown heartbeat, per moving view: the slow motion starts slow, the flush at real speed.
  const periods = { animation: SPEEDS_S[0], flush: REAL_SPEED };
  const animStart = performance.now();
  const fixedPhase = params.has("phase") ? Number(params.get("phase")) : null; // screenshots / debugging
  let picked = -1; // region under the mouse
  let pendingSave = null; // baseline name we asked the server to save
  let pendingUse = false; // asked the server to switch baselines
  let items = []; // saved baselines: [{name, saved_at?, confident_regions?}]
  let active = null; // the baseline the server compares with (from the "baselines" message)

  function startView() {
    const asked = params.get("view");
    if (asked && VIEWS[asked]) return asked;
    try {
      const saved = localStorage.getItem("pulsescape.mapView");
      if (saved && VIEWS[saved]) return saved;
    } catch { /* storage blocked: use the default */ }
    return "strength";
  }

  // ---- 3D face (loads regions + canonical face, then three.js) ----------------------------

  (async () => {
    try {
      const [regionsJson, objText] = await Promise.all([
        fetch("/shared/regions.json").then((r) => r.json()),
        fetch("/shared/canonical_face_model.obj").then((r) => r.text()),
      ]);
      regions = regionsJson.regions;
      ids = regions.map((r) => r.id);
      const obj = parseObj(objText);
      face = await createFace3D($("face3d"), { obj, regions, features: regionsJson.features });
      scan = createScanPanel({ face, obj, regions, features: regionsJson.features, onShape: () => render(), params });
    } catch (err) {
      console.error(err);
      $("stagemsg").hidden = false;
      $("stagemsg").textContent = `3D face unavailable (${err?.message ?? err}). The numbers below still work.`;
      return;
    }
    face.onPick((k) => {
      picked = k;
      renderInfo();
    });
    face.onFrame((now) => {
      if (!MOVING.includes(view) || !ctx.ok) return;
      const phase = currentPhase(now);
      paint(phase);
      drawPhaseChart(phase);
    });
    if (map?.landmarks) face.setShape(map.landmarks);
    render();
  })();

  /** Seconds one heartbeat takes on screen in the current view. */
  function period() {
    const p = periods[view] ?? SPEEDS_S[0];
    if (p !== REAL_SPEED) return p;
    return finite(map?.bpm) && map.bpm > 0 ? 60 / map.bpm : 1;
  }

  function currentPhase(now = performance.now()) {
    return finite(fixedPhase) ? fixedPhase : slowPhase(now, animStart, period());
  }

  /** Colour the face for the moment `phase` of the heartbeat: the mask, and the scan if one is shown. */
  function paint(phase) {
    face?.setColours(regionColours(view, ids, ctx, range, phase));
    if (scan?.active()) {
      const pump = pumpAt(ctx.beat, phase);
      scan.paint(ids.map((id) => regionPaint(view, id, ctx, range, phase, pump)));
    }
  }

  // ---- view buttons, speed, baseline controls ---------------------------------------------

  for (const b of $("views").querySelectorAll("button")) {
    b.addEventListener("click", () => {
      view = b.dataset.view;
      try {
        localStorage.setItem("pulsescape.mapView", view);
      } catch { /* not remembered: fine */ }
      render();
    });
  }
  for (const b of $("speeds").querySelectorAll("button")) {
    b.addEventListener("click", () => {
      if (MOVING.includes(view)) periods[view] = Number(b.dataset.period);
      render();
    });
  }

  $("baselinesel").addEventListener("change", () => {
    const name = $("baselinesel").value || null;
    if (!send({ type: "use_baseline", name })) {
      renderBaseline(); // back to what the server is really doing
      return note("Not connected to the server: nothing changed.", "warn");
    }
    pendingUse = true;
    note(name ? `Asked the server to compare with “${name}”…` : "Turning the comparison off…", "dim");
  });
  $("baselinesave").addEventListener("click", () => {
    const name = $("baselinename").value.trim();
    if (!NAME_RULE.test(name)) return note("Name: up to 40 letters, digits, spaces, - or _, starting with a letter or digit.", "warn");
    if (!map || map.status !== "ok" || !finite(map.bpm) || stale) {
      return note("Saving needs a current (live) map with a heartbeat.", "warn");
    }
    if (!send({ type: "save_baseline", name })) return note("Not connected to the server: not saved.", "warn");
    pendingSave = name;
    note(`Saving the current map as “${name}”…`, "dim");
  });

  function note(text, cls = "dim") {
    $("baselinenote").textContent = text;
    $("baselinenote").className = cls;
  }

  // ---- messages ---------------------------------------------------------------------------

  function onMap(msg) {
    if (!msg || typeof msg !== "object") return;
    if (msg.status === "paused" || msg.status === "error") {
      // No new map right now (face lost, part of the face out of view, or the
      // server couldn't compute one): keep the last map, dimmed, with the reason.
      lastMapAt = performance.now(); // the server is still talking: not a silence for the watchdog
      const reason = msg.reason ? msg.reason[0].toUpperCase() + msg.reason.slice(1) : "No new map";
      if (map) return markStale(reason);
      $("mapstatus").textContent = `${reason}: no map yet`;
      $("mapstatus").className = "warn";
      return;
    }
    map = msg;
    lastMapAt = performance.now();
    stale = false;
    $("pulsemap").classList.remove("stale");
    if (face && Array.isArray(msg.landmarks)) face.setShape(msg.landmarks);
    render();
  }

  function onBaselines(msg) {
    items = (Array.isArray(msg?.items) ? msg.items : [])
      .map((it) => (typeof it === "string" ? { name: it } : it))
      .filter((it) => typeof it?.name === "string" && it.name);
    if ("active" in (msg ?? {})) active = msg.active ?? null;
    if (pendingSave && items.some((it) => it.name === pendingSave)) {
      note(`Saved “${pendingSave}”. Choose it above to compare later sessions with it.`, "ok");
      pendingSave = null;
    } else if (pendingUse) {
      note(active ? `Comparing with “${active}” from the next map on.` : "Comparison turned off.", "dim");
    }
    pendingUse = false;
    renderBaseline();
  }

  /** The server refused something (viewer.js also shows it in the banner). */
  function onServerError(message) {
    if (!pendingSave && !pendingUse) return;
    note(`${pendingSave ? "Not saved" : "Not changed"}: ${message}`, "warn");
    pendingSave = null;
    pendingUse = false;
    renderBaseline();
  }

  /** Old map on screen: dim it and say why (same reasons as the rest of the page). */
  function markStale(text) {
    if (!map) return;
    stale = true;
    $("pulsemap").classList.add("stale");
    $("mapstatus").textContent = staleMapText(text);
    $("mapstatus").className = "warn";
    $("baselinesave").disabled = true;
  }

  /** A different phone session or recording: the old map doesn't belong to it. */
  function clear() {
    map = null;
    stale = false;
    picked = -1;
    $("pulsemap").classList.remove("stale");
    face?.setShape(null);
    render();
  }

  /** Called every second: a live source that has stopped sending maps. */
  function watchdog(phone) {
    if (!map || stale || !["connected", "replaying"].includes(phone)) return;
    const silent = (performance.now() - lastMapAt) / 1000;
    if (silent > MAP_WATCHDOG_S) markStale(`No map update from the server for ${silent.toFixed(0)} s`);
  }

  // ---- drawing the panel ------------------------------------------------------------------

  function render() {
    ctx = mapContext(map);
    range = viewRange(view, map);
    for (const b of $("views").querySelectorAll("button")) b.classList.toggle("on", b.dataset.view === view);
    for (const b of $("speeds").querySelectorAll("button")) b.classList.toggle("on", Number(b.dataset.period) === periods[view]);
    renderStatus();
    renderLegend();
    renderAnimation();
    const sym = symmetrySummary(map);
    $("symmetry").textContent = sym.text;
    $("symmetry").className = `mapresult ${sym.cls}`;
    renderBaseline();
    renderInfo();
    paint(currentPhase());
  }

  function renderStatus() {
    $("baselinesave").disabled = !(map?.status === "ok" && finite(map.bpm)) || stale;
    if (stale) return; // keeps the reason
    const el = $("mapstatus");
    if (!map) {
      el.textContent = "Waiting for the pulse map… (it needs a phone sending skin regions)";
      el.className = "dim";
    } else if (map.status === "no_regions") {
      el.textContent = map.reason
        ? `No pulse map: ${map.reason}.`
        : "No pulse map: this source sends no skin-region colours " +
          "(an older recording, the phone page opened with ?regions=0, or a phone with different regions).";
      el.className = "dim";
    } else if (map.status !== "ok") {
      const s = finite(map.seconds) ? Math.floor(map.seconds) : "?";
      const need = finite(map.needed) ? Math.round(map.needed) : "?";
      el.textContent = `Collecting face data for the map: ${s} of ${need} s (keep still, face the camera)`;
      el.className = "dim";
    } else {
      const all = map.regions ?? [];
      const n = all.filter((r) => finite(r.confidence) && r.confidence >= LOW_CONFIDENCE).length;
      const ref = finite(map.bpm)
        ? ` · whole-face reference ${map.bpm.toFixed(0)} BPM${finite(map.reference_snr_db) ? `, SNR ${map.reference_snr_db.toFixed(1)} dB` : ""}`
        : "";
      const win = finite(map.window_s) ? ` · from the last ${Math.round(map.window_s)} s` : "";
      el.textContent = `${n} of ${all.length} regions confident${win}${ref}`;
      el.className = n >= all.length / 2 ? "ok" : "warn";
    }
  }

  function renderLegend() {
    const v = VIEWS[view];
    const el = $("legend");
    const title = document.createElement("div");
    title.className = "lt";
    title.textContent = `${v.title}: estimated, experimental`;
    const bar = document.createElement("div");
    bar.className = "bar";
    bar.style.background = scaleGradientCss(v.scale);
    const ticks = document.createElement("div");
    ticks.className = "ticks";
    for (const tick of ctx.ok ? range.ticks : []) { // no numbers until there is a map to scale them by
      const t = valueToT(view, tick, range);
      const s = document.createElement("span");
      s.textContent = range.format(tick);
      s.style.left = `${(t * 100).toFixed(1)}%`;
      s.style.transform = t < 0.02 ? "none" : t > 0.98 ? "translateX(-100%)" : "translateX(-50%)";
      ticks.append(s);
    }
    if (v.custom) return el.replaceChildren(title, ...flushLegend());
    const ends = document.createElement("div");
    ends.className = "ends";
    ends.append(...v.ends.map((text) => Object.assign(document.createElement("span"), { textContent: text })));
    const unit = document.createElement("div");
    unit.className = "unit";
    unit.textContent = v.unit;
    const rows = [title, bar, ticks, ends, unit];
    if (view === "change" && map?.status === "ok" && !map.baseline) {
      rows.push(swatch(NOT_MEASURED_RGB, "No baseline chosen: pick one below to compare with."));
    }
    if (v.diverging) {
      const row = swatch(null, "faded like this: within its uncertainty (could be noise)");
      row.firstChild.style.background = scaleGradientCss(v.scale, FADE);
      row.firstChild.className = "wide";
      rows.push(row);
    }
    if (view !== "confidence") rows.push(swatch(LOW_CONFIDENCE_RGB, "grey: low confidence (below 0.5), not shown; point at it for the reason"));
    rows.push(swatch(NOT_MEASURED_RGB, "light grey: not measured (eyes, brows, lips, nostrils, face edge)"));
    el.replaceChildren(...rows);
  }

  /** The legend of "Pulse on the face": not one scale, but what red, blue and grey mean. */
  function flushLegend() {
    const onScan = !!scan?.active();
    const skin = onScan ? [0.78, 0.6, 0.52] : FLUSH.skin; // on a scan the skin is your own; this is only the legend's sample
    const bar = (to, text) => {
      const row = swatch(null, text);
      row.firstChild.className = "wide";
      row.firstChild.style.background = `linear-gradient(to right, ${rgbCss(skin)}, ${rgbCss(mix(skin, to, 0.9))})`;
      return row;
    };
    const unit = document.createElement("div");
    unit.className = "unit";
    unit.textContent = "Compared with what is typical for this face right now (the middle value of all trusted regions), " +
      "not with any outside norm. Exaggerated: the real change is about a thousandth of the skin's brightness.";
    const rows = [
      bar(FLUSH.red, "red, pumping: flushes with each heartbeat; redder where the pulse is stronger"),
      bar(FLUSH.blue, "blue, steady: pulses less than the rest of this face; deeper = weaker"),
      swatch(mix(skin, FLUSH.blue, FLUSH.blueMax * FLUSH.faint), "faint blue: less, but within its uncertainty (could be noise)"),
      swatch(LOW_CONFIDENCE_RGB, onScan
        ? "skin shown in grey: low confidence (below 0.5), not shown; point at it for the reason"
        : "grey: low confidence (below 0.5), not shown; point at it for the reason"),
    ];
    if (!onScan) rows.push(swatch(NOT_MEASURED_RGB, "light grey: not measured (eyes, brows, lips, nostrils, face edge)"));
    else rows.push(swatch(skin, "your own colours: not measured there (eyes, brows, lips, nostrils, face edge), or between beats"));
    rows.push(unit);
    return rows;
  }

  function swatch(rgb, text) {
    const row = document.createElement("div");
    row.className = "sw";
    const i = document.createElement("i");
    if (rgb) i.style.background = rgbCss(rgb);
    row.append(i, text);
    return row;
  }

  function renderAnimation() {
    const on = MOVING.includes(view);
    $("anim").hidden = !on;
    if (!on) return;
    const bpm = finite(map?.bpm) ? map.bpm : null;
    const real = bpm ? 60 / bpm : null;
    const shown = period();
    const atReal = periods[view] === REAL_SPEED;
    const pace = !real
      ? (atReal ? "Real speed (waiting for the map)." : `Slow motion: one heartbeat shown over ${shown} s (waiting for the map).`)
      : atReal
        ? `Real speed: one heartbeat every ${real.toFixed(2)} s, your estimated ${bpm.toFixed(0)} BPM.`
        : `Slow motion: one heartbeat (${real.toFixed(2)} s at ${bpm.toFixed(0)} BPM) shown over ${shown} s, ${(shown / real).toFixed(1)}× slower than real.`;
    $("animtext").textContent = view === "flush"
      ? `${pace} What pumps is your AVERAGE heartbeat of the last half minute, replayed; not each beat as it happens. ` +
        "The curve is that average beat; the line is the moment shown on the face."
      : `${pace} The curve is the average beat of the confident regions; ` +
        "the line is the moment shown on the face (0 = the whole face's pulse peak).";
    if (!ctx.ok) drawPhaseChart(null);
    else if (finite(fixedPhase) || !face) drawPhaseChart(currentPhase());
  }

  function drawPhaseChart(phase) {
    const c = $("phasechart");
    const dpr = window.devicePixelRatio || 1;
    const w = Math.round(c.clientWidth * dpr);
    const h = Math.round(c.clientHeight * dpr);
    if (!w || !h) return;
    if (c.width !== w || c.height !== h) {
      c.width = w;
      c.height = h;
    }
    const g = c.getContext("2d");
    g.clearRect(0, 0, w, h);
    g.strokeStyle = "#263040";
    g.lineWidth = 1;
    g.beginPath();
    g.moveTo(0, h / 2);
    g.lineTo(w, h / 2);
    g.stroke();
    const beat = meanBeat(map);
    if (!beat || phase == null) return;
    const peak = Math.max(...beat.map(Math.abs)) || 1;
    g.strokeStyle = "#e6edf3";
    g.lineWidth = 1.5 * dpr;
    g.beginPath();
    for (let k = 0; k <= beat.length; k++) {
      const x = (k / beat.length) * w;
      const y = h / 2 - (beat[k % beat.length] / peak) * (h / 2 - 4 * dpr);
      if (k === 0) g.moveTo(x, y);
      else g.lineTo(x, y);
    }
    g.stroke();
    g.strokeStyle = "#2f81f7";
    g.lineWidth = 2 * dpr;
    g.beginPath();
    g.moveTo(phase * w, 0);
    g.lineTo(phase * w, h);
    g.stroke();
  }

  function renderBaseline() {
    const sel = $("baselinesel");
    const current = active ?? map?.baseline?.name ?? null;
    const all = [...items];
    if (current && !all.some((it) => it.name === current)) all.push({ name: current });
    const label = (it) => {
      const when = typeof it.saved_at === "string" ? ` · ${it.saved_at.slice(0, 16).replace("T", " ")}` : "";
      const n = finite(it.confident_regions) ? ` · ${it.confident_regions} regions` : "";
      return `${it.name}${when}${n}`;
    };
    // Rebuild only when the list changes: maps arrive every second and
    // rebuilding would close the list while someone is choosing.
    const key = JSON.stringify([all.map(label), current]);
    if (key !== sel.dataset.key) {
      sel.dataset.key = key;
      sel.replaceChildren(
        Object.assign(document.createElement("option"), { value: "", textContent: "none" }),
        ...all.map((it) => Object.assign(document.createElement("option"), { value: it.name, textContent: label(it) })),
      );
      sel.value = current ?? "";
    }
    const summary = $("baselinesummary");
    if (map?.status === "ok" && map.baseline) {
      const s = map.baseline.compare?.summary;
      summary.textContent = `Compared with “${map.baseline.name}”${s ? `: ${s}` : ""} (changes count only where bigger than the measured noise).`;
    } else {
      summary.textContent = "";
    }
  }

  function renderInfo() {
    const el = $("mapinfo");
    if (!ctx.ok) {
      el.textContent = "";
      return;
    }
    if (picked < 0 || !ids[picked]) {
      el.textContent = "Point at a region (or tap it) to see its numbers.";
      el.className = "mapresult dim"; // mapresult: dims with an old map
      return;
    }
    const id = ids[picked];
    const r = ctx.byId.get(id);
    const side = regions[picked]?.side === "left" ? "your left side" : "your right side";
    if (!r) {
      el.textContent = `${id} (${side}): not in this map.`;
      return;
    }
    const parts = [`${id} (${side})`];
    if (finite(r.strength)) parts.push(`strength ${r.strength.toFixed(2)}${finite(r.strength_err) ? ` ± ${r.strength_err.toFixed(2)}` : ""}%`);
    if (view === "flush" && finite(r.strength) && finite(ctx.typical)) {
      parts.push(`${(r.strength / ctx.typical).toFixed(2)}× the typical ${ctx.typical.toFixed(2)}%`);
    }
    if (finite(r.delay_ms)) parts.push(`delay ${signed(r.delay_ms)}${finite(r.delay_err_ms) ? ` ± ${r.delay_err_ms.toFixed(0)}` : ""} ms`);
    if (finite(r.confidence)) parts.push(`confidence ${r.confidence.toFixed(2)}`);
    if (finite(r.pixels)) parts.push(`${r.pixels} px`);
    const s = ctx.symmetry.get(id);
    if (view === "symmetry" && s) {
      parts.push(`vs ${s.mirror}: ${s.ratio.toFixed(2)}×${finite(s.err) ? ` ± ${s.err.toFixed(2)}` : ""}${s.significant ? "" : " (within the uncertainty)"}`);
    }
    const c = ctx.change.get(id);
    if (view === "change" && c && finite(c.change)) {
      parts.push(`vs baseline ${signed(c.change * 100)}%${finite(c.change_err) ? ` ± ${(c.change_err * 100).toFixed(0)}%` : ""}${c.significant ? "" : " (within the uncertainty)"}`);
    }
    let text = parts.join(" · ");
    const low = !(finite(r.confidence) && r.confidence >= LOW_CONFIDENCE);
    if (isWeak(r)) text += " · measured well, pulses less than the rest of this face (too little to follow: no timing)";
    else if (low) text += ` · greyed out: ${(r.reasons ?? []).join(", ") || "low confidence"}`;
    else if (r.reasons?.length) text += ` · note: ${r.reasons.join(", ")}`;
    el.textContent = text;
    el.className = low && !isWeak(r) ? "mapresult warn" : "mapresult";
  }

  render();
  return { onMap, onBaselines, onServerError, markStale, clear, watchdog, hasMap: () => !!map };
}
