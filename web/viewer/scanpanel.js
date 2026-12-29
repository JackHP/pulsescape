// The viewer's "Shape" controls: the generic mask, or a 3D scan of your own
// face. Choosing a scan, adding one, matching it to
// the face (once), and handing the map's colours to it.
//
//   scanface.js   the arithmetic and the drawing of a scan
//   scanfit.js    finding the face on a scan
//   this file     the buttons and the order things happen in
//
// A scan goes through these states:
//   loading -> unmatched  the whole scan as it came, to look at and turn
//           -> finding    the page looks for the face on it
//           -> check      found: cut to the mask, with the mask's outlines
//                         on it; you say whether they sit right
//           -> ready      saved; the map is painted on it from now on
// "clicking" is the by-hand way from unmatched to check: six points.

import { looksLikeGlb, sendScan } from "/scan/scan.js";
import { MAX_RESIDUAL_CM, createScanFace, mat3, readGlb } from "./scanface.js";

const $ = (id) => document.getElementById(id);
const REMEMBER = "pulsescape.scan";

/**
 * face: the 3D face (face3d.js). obj, regions, features: the mask.
 * onShape(): called whenever what is shown has changed (the map repaints it).
 * hatch: screen pixels between hatch stripes for "measured, not trusted" (0: grey instead; scanface.js).
 * twin: () => a second 3D face or null (before and after, pair.js). Once a scan is matched and
 *       saved, the second face shows it too, with paint of its own.
 * Returns { paint(paints, twinPaints), active(), ready, twinChanged() }.
 */
export function createScanPanel({ face, obj, regions, features, onShape, params = new URLSearchParams(), hatch = 0, twin = null }) {
  const THREE = face.THREE;
  let name = ""; // the chosen scan ("" = the generic mask)
  let pieces = null; // its surface, from the .glb file
  let overlay = null; // how it is drawn now
  let shownFit = null; // the fit it is drawn with (null: the whole scan, unmatched)
  let twinOverlay = null; // the same scan on the second face
  let twinOf = null; // ...made for this overlay
  let finder = null;
  let pending = null; // a fit found but not yet confirmed
  let mode = "none";
  let token = 0; // counts choices, so a slow load of a scan left behind is dropped

  function note(text, cls = "dim") {
    $("scannote").textContent = text;
    $("scannote").className = cls;
  }

  function actions(...buttons) {
    $("scanactions").replaceChildren(...buttons.map(([label, fn, primary]) => {
      const b = document.createElement("button");
      b.textContent = label;
      if (primary) b.className = "primary";
      b.addEventListener("click", fn);
      return b;
    }));
  }

  function drop() {
    face.onPoint(null);
    face.setOverlay(null);
    overlay?.dispose();
    overlay = null;
  }

  /** Draw the scan: with a fit (cut to the mask, paintable) or without (all of it, free to turn). */
  function show(fit, { check = false } = {}) {
    drop();
    overlay = createScanFace(THREE, { pieces, fit, obj, regions, features, hatch });
    shownFit = fit;
    overlay.showOutlines(check);
    face.setOverlay(overlay, { free: !fit });
    face.resetView();
    onShape();
  }

  /** The second face shows the same scan while it is matched and saved; in every other state, the mask. */
  function syncTwin() {
    const other = twin?.();
    if (!other) return;
    const want = mode === "ready" && overlay?.matched ? overlay : null;
    if (want === twinOf) return;
    other.setOverlay(null);
    twinOverlay?.dispose();
    twinOverlay = null;
    twinOf = want;
    if (!want) return;
    twinOverlay = createScanFace(THREE, { pieces, fit: shownFit, obj, regions, features, hatch });
    other.setOverlay(twinOverlay);
  }

  function setMode(next, text, cls) {
    mode = next;
    syncTwin();
    $("scanbox").hidden = mode === "none";
    if (text != null) note(text, cls);
    const again = ["Match it again", () => unmatched("The whole scan again. Find the face on it.")];
    if (mode === "unmatched") {
      actions(["Find my face", () => find(false), true], ["Find it from this view", () => find(true)], ["Click six points myself", clicking]);
    } else if (mode === "check") {
      actions(["Looks right: save", save, true], ["Try again", again[1]]);
    } else if (mode === "ready") {
      actions(again);
    } else if (mode === "clicking") {
      actions(["Stop", () => unmatched("Stopped. Find the face on the scan.")]);
    } else actions();
  }

  function unmatched(text) {
    pending = null;
    show(null);
    setMode("unmatched", text ?? "The whole scan, not matched to the face yet. Drag to turn it.");
  }

  async function choose(next) {
    const mine = ++token;
    name = next;
    try {
      next ? localStorage.setItem(REMEMBER, next) : localStorage.removeItem(REMEMBER);
    } catch { /* not remembered: fine */ }
    finder?.dispose();
    finder = null;
    pending = null;
    pieces = null;
    drop();
    onShape();
    if (!name) return setMode("none");
    setMode("loading", "Reading the scan.");
    try {
      const [read, saved] = await Promise.all([
        readGlb(THREE, `/api/scans/${name}/scan.glb`),
        fetch(`/api/scans/${name}/fit`).then((r) => (r.ok ? r.json() : null)).catch(() => null),
      ]);
      if (mine !== token) return;
      pieces = read;
      if (saved) {
        show(saved);
        setMode("ready", readyText());
      } else unmatched();
    } catch (err) {
      if (mine !== token) return;
      console.error(err);
      setMode("error", `This scan cannot be shown: ${err?.message ?? err}.`, "warn");
    }
  }

  const readyText = () => {
    const s = overlay?.stats;
    return `Your scan, cut to the mask's outline${s ? ` (${s.faceTriangles.toLocaleString()} of ${s.triangles.toLocaleString()} triangles)` : ""}. The map is painted on it.`;
  };

  async function find(fromThisView) {
    const mine = token;
    const turn = face.getTurn();
    setMode("finding", "Getting the face finder ready.");
    try {
      const { createFinder } = await import("./scanfit.js");
      finder ??= await createFinder(THREE, pieces, obj.vertices);
      if (mine !== token) return;
      const fit = await finder.find({
        start: fromThisView ? mat3.turn(turn.pitch, turn.yaw) : null,
        onProgress: (text) => mine === token && note(text),
      });
      if (mine !== token) return;
      if (fit.error) {
        return unmatched(fromThisView
          ? `Not found from this view: ${fit.error}. Turn the face towards you and try again, or click six points.`
          : `Not found: ${fit.error}. Turn the face towards you and use “Find it from this view”, or click six points.`);
      }
      found(fit);
    } catch (err) {
      if (mine !== token) return;
      console.error(err);
      unmatched(`The face finder could not run (${err?.message ?? err}). You can still click six points.`);
    }
  }

  function found(fit) {
    pending = fit;
    show(fit, { check: true });
    const how = fit.method === "clicked" ? "From your six points" : "Found";
    setMode("check", `${how}. Do the green outlines sit on your eyes, brows and lips? ` +
      `(${fit.hits} of 468 points landed; ${fit.residual_cm.toFixed(1)} cm from a generic face, ${MAX_RESIDUAL_CM} allowed.)`);
  }

  async function save() {
    if (!pending) return;
    const mine = token;
    const { version, method, rotation, scale, centre, landmarks, residual_cm } = pending;
    try {
      const r = await fetch(`/api/scans/${name}/fit`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ version, method, rotation, scale, centre, landmarks, residual_cm }),
      });
      if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error ?? `the server answered ${r.status}`);
    } catch (err) {
      return note(`Not saved: ${err?.message ?? err}.`, "warn");
    }
    if (mine !== token) return;
    pending = null;
    overlay?.showOutlines(false);
    setMode("ready", readyText());
    refresh();
    onShape();
  }

  /** Matching by hand: six clicks on the scan, then scanfit.js fromClicks(). */
  async function clicking() {
    const mine = token;
    setMode("clicking", "Getting ready.");
    let points;
    try {
      const fit = await import("./scanfit.js");
      finder ??= await fit.createFinder(THREE, pieces, obj.vertices);
      points = fit.CLICK_POINTS;
    } catch (err) {
      console.error(err);
      return unmatched(`Matching by hand could not start (${err?.message ?? err}).`);
    }
    if (mine !== token || mode !== "clicking") return;
    const clicks = [];
    const ask = () => note(`Turn the face towards you, then click: ${points[clicks.length].say} (${clicks.length + 1} of ${points.length}).`, "accent");
    ask();
    face.onPoint((hit) => {
      if (mine !== token || mode !== "clicking") return;
      const local = overlay.object.worldToLocal(hit.point.clone());
      clicks.push({ index: points[clicks.length].index, point: overlay.toScan(local) });
      if (clicks.length < points.length) return ask();
      face.onPoint(null);
      const fit = finder.fromClicks(clicks);
      if (fit.error) return unmatched(`Those six points did not work: ${fit.error}. Try again.`);
      found(fit);
    });
  }

  // ---- the list of scans, and adding one ------------------------------------------------------

  async function refresh() {
    let items = [];
    try {
      items = await fetch("/api/scans").then((r) => (r.ok ? r.json() : []));
    } catch { /* no server (the demo page): only the mask */ }
    const sel = $("shapesel");
    sel.replaceChildren(
      Object.assign(document.createElement("option"), { value: "", textContent: "generic mask" }),
      ...items.map((s) => Object.assign(document.createElement("option"), {
        value: s.name,
        textContent: `my scan ${s.name.replace("_", " ")}, ${s.size_mb} MB${s.matched ? "" : ", not matched yet"}`,
      })),
    );
    if (name && !items.some((s) => s.name === name)) name = "";
    sel.value = name;
    return items;
  }

  $("shapesel").addEventListener("change", () => choose($("shapesel").value));
  $("scanfile").addEventListener("change", async () => {
    const file = $("scanfile").files?.[0];
    $("scanfile").value = "";
    if (!file) return;
    $("scanbox").hidden = false;
    if (!(await looksLikeGlb(file))) return note(`“${file.name}” is not a GLB file. In the scanning app choose Export, then GLB.`, "warn");
    const mb = (file.size / 1e6).toFixed(1);
    note(`Sending ${mb} MB to the server.`);
    try {
      const answer = await sendScan(file, (f) => note(`Sending ${mb} MB to the server: ${(f * 100).toFixed(0)}%`));
      await refresh();
      $("shapesel").value = answer.name;
      choose(answer.name);
    } catch (err) {
      note(`Not added: ${err.message}.`, "warn");
    }
  });

  const ready = refresh().then((items) => {
    let want = params.get("scan");
    try {
      want ??= localStorage.getItem(REMEMBER);
    } catch { /* storage blocked */ }
    if (want && items.some((s) => s.name === want)) {
      $("shapesel").value = want;
      return choose(want);
    }
  });

  return {
    ready,
    /** Is a matched scan on screen (so the map should be painted on it)? */
    active: () => !!overlay?.matched,
    /** paints: one {rgb, a, grey} per region (scanface.js regionPaint()); twinPaints: the same for the second face. */
    paint(paints, twinPaints = null) {
      if (overlay?.matched) overlay.setPaint(paints);
      if (twinOverlay) twinOverlay.setPaint(twinPaints);
    },
    /** The second face has just been made (or taken away): give it the scan if one is ready. */
    twinChanged() {
      twinOf = null;
      twinOverlay?.dispose();
      twinOverlay = null;
      syncTwin();
    },
    state: () => ({ name, mode, stats: overlay?.stats ?? null, pending: pending ? { method: pending.method, residual_cm: pending.residual_cm, hits: pending.hits } : null }),
  };
}
