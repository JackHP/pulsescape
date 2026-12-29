"""Command line: `python -m pulsescape <command>`."""

from __future__ import annotations

import argparse

from . import __version__, config


def _analyze_extras(rec, analysis, deep: bool = False) -> None:
    """After the heart-rate tables: the phone's own shake, and any reference heart rate noted."""
    import numpy as np

    from .signal.analyze import FACE
    from .signal.shake import collect, format_summary, summarise

    face = analysis.tracks[FACE].summary()
    heart = face.get("bpm_median") if face.get("valid") else None
    print()
    for line in format_summary(summarise(collect(rec.frames())), heart):
        print(line)
    refs = rec.references()
    if refs:
        typical = float(np.median([r["bpm"] for r in refs]))
        said = ", ".join(f"{r['bpm']:.0f}" + (f" ({r['note']})" if r["note"] else "") for r in refs[:8])
        print(f"Reference heart rate noted: {said}.")
        if heart is not None:
            off = heart - typical
            verdict = "agrees" if abs(off) <= 3 else "DISAGREES"
            print(f"  Estimated from the face: {heart:.1f}; reference {typical:.0f}: {verdict} ({off:+.1f}).")
    else:
        print("No reference heart rate noted (add one:  python -m pulsescape note <recording> --bpm 72).")
    # The live view, replayed: when was the rate shown as clear, and when held back and why?
    from .livecheck import format_timeline, timeline
    from .regions import load_regions

    print()
    for line in format_timeline(timeline(rec, load_regions(), analysis.method)):
        print(line)
    if deep:
        # The slow pass: every moment judged with the whole recording, before and after it.
        from . import deepcheck

        print()
        for line in deepcheck.format_deep(deepcheck.deep(rec, load_regions()), refs):
            print(line)


def _note_command(args) -> None:
    import json
    import time

    from .recording.reader import resolve

    if not 20 <= args.bpm <= 250:
        raise SystemExit("note: --bpm should be a heart rate between 20 and 250")
    rec = resolve(args.recording)
    # Kept with the recording's other events, marked as added afterwards (no phone-clock time).
    line = json.dumps({"t_received_ns": time.time_ns(),
                       "message": {"type": "reference", "bpm": args.bpm, "t_ms": None, "note": args.text,
                                   "added": "afterwards"}})
    with open(rec.dir / "events.jsonl", "a", encoding="utf-8") as f:
        f.write(line + "\n")
    print(f"{rec.name}: reference heart rate {args.bpm:g} noted" + (f" ({args.text})" if args.text else "") + ".")


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(
        prog="pulsescape",
        description="Pulsescape: experimental rPPG pulse visualization (not a medical device).",
    )
    parser.add_argument("--version", action="version", version=f"pulsescape {__version__}")
    sub = parser.add_subparsers(dest="command", required=True)

    p_serve = sub.add_parser("serve", help="start the HTTPS server for the phone page and viewer")
    p_serve.add_argument("--port", type=int, default=config.HTTPS_PORT)

    p_cert = sub.add_parser("cert", help="make the local HTTPS certificate (mkcert)")
    p_cert.add_argument("--ip", help="Wi-Fi IP to put in the certificate (default: auto-detect)")
    p_cert.add_argument(
        "--serve-ca",
        action="store_true",
        help="don't make a certificate; serve the CA to the iPhone over plain HTTP until Ctrl+C",
    )

    p_vendor = sub.add_parser("vendor", help="download the browser libraries: MediaPipe for the phone page, three.js for the viewer (pinned, hash-checked)")
    p_vendor.add_argument("--force", action="store_true", help="download again even if up to date")

    p_preview = sub.add_parser("patches-preview", help="draw shared/patches.json on the canonical face (PNG)")
    p_preview.add_argument("out", nargs="?", default="docs/patches.png")

    p_regions = sub.add_parser("regions", help="(re)generate shared/regions.json and docs/regions.png")
    p_regions.add_argument("--cell", type=float, help="region size in cm, seen from the front")

    sub.add_parser("recordings", help="list recorded sessions")
    sub.add_parser("scans", help="list the 3D face scans sent to this PC (for the viewer's 'my scan' shape)")
    p_timing = sub.add_parser("timing", help="timing report for a recording (fps, jitter, drops, latency)")
    p_timing.add_argument("recording", help="folder name in recordings/, or a path")
    p_export = sub.add_parser("export", help="export a recording's per-frame numbers to CSV")
    p_export.add_argument("recording", help="folder name in recordings/, or a path")
    p_export.add_argument("--out", help="CSV file (default: frames.csv inside the recording)")

    p_analyze = sub.add_parser("analyze", help="pulse and estimated heart rate from a recording")
    p_analyze.add_argument("recording", help="folder name in recordings/, or a path")
    p_analyze.add_argument(
        "--method", default="all", choices=["pos", "chrom", "green", "all"], help="default: all three, POS first"
    )
    p_analyze.add_argument("--deep", action="store_true",
                           help="also follow the rate through the whole recording, forward and backward "
                                "(slower; better than the live display on hand-held recordings)")

    p_engine = sub.add_parser("engine-check", help="compare the phone's own pulse maths (JavaScript, web/engine/) with "
                                                   "the server's on a recording (needs Node.js)")
    p_engine.add_argument("recording", help="recording name (see 'recordings') or path")
    p_engine.add_argument("--every", type=float, default=5.0, help="seconds between the moments compared (default 5)")
    p_note = sub.add_parser("note", help="note a reference heart rate for a recording (from a watch, an "
                                         "oximeter, a counted pulse), to score estimates against")
    p_note.add_argument("recording", help="folder name in recordings/, or a path")
    p_note.add_argument("--bpm", type=float, required=True, help="the reference heart rate, beats per minute")
    p_note.add_argument("--text", default="", help="where it came from, e.g. \"finger oximeter\"")

    p_map = sub.add_parser("map", help="estimated pulse map of a recording (table + PNG)")
    p_map.add_argument("recording", help="folder name in recordings/, or a path")
    p_map.add_argument("--at", type=float, help="seconds into the recording (default: its end); "
                                                "the map uses the 30 s before this")
    p_map.add_argument("--out", help="folder for the PNGs (default: the recording's folder)")

    p_mag = sub.add_parser("magnify", help="make the pulse visible in a video file you filmed (opt-in; "
                                           "writes an MP4: original | magnified)")
    p_mag.add_argument("video", help="a video file (e.g. from the iPhone Camera app, copied by USB)")
    p_mag.add_argument("--out", help="MP4 to write (default: <video>-magnified.mp4 next to it)")
    p_mag.add_argument("--bpm", type=float, help="heart rate to amplify (default: found in the video)")
    p_mag.add_argument("--gain", type=float, default=80.0, help="how much to exaggerate (default 80)")
    p_mag.add_argument("--start", type=float, default=0.0, help="seconds into the video to start")
    p_mag.add_argument("--seconds", type=float, help="how much to process (default: all, up to 120 s)")
    p_mag.add_argument("--scale", type=float, default=0.5, help="output size relative to the video (default 0.5)")
    p_mag.add_argument("--magnified-only", action="store_true", help="no side-by-side original")

    p_sim = sub.add_parser("simulate", help="fake phone with a known heart rate (server must be running)")
    p_sim.add_argument("--bpm", type=float, default=72.0)
    p_sim.add_argument("--seconds", type=float, help="stop after this long (default: until Ctrl+C)")
    p_sim.add_argument("--bob-bpm", type=float, help="add brightness bobbing at this rate (fools GREEN)")
    p_sim.add_argument(
        "--asymmetry", type=float, default=1.0,
        help="the subject's left side pulses this much as strongly as the right (default 1: symmetric)",
    )
    p_sim.add_argument(
        "--sweep-ms", type=float,
        help="made-up timing gradient: forehead top this much later than the chin (default 30; "
             "try 200 to watch a wave in the slow-motion heartbeat)",
    )
    p_sim.add_argument(
        "--face", metavar="RECORDING",
        help="use your face from a recording (its landmarks and head movements, not its colours) "
             "with the simulated pulse on it",
    )
    p_sim.add_argument("--shake-bpm", type=float, help="also send motion-sensor samples of a hand trembling at "
                                                       "this rate (sensors only: the picture does not shake)")
    p_sim.add_argument("--host", default="localhost")
    p_sim.add_argument("--port", type=int, default=config.HTTPS_PORT)

    args = parser.parse_args(argv)

    if args.command == "simulate":
        import asyncio

        from .simulate import run

        try:
            asyncio.run(run(bpm=args.bpm, seconds=args.seconds, host=args.host, port=args.port, bob_bpm=args.bob_bpm,
                            asymmetry=args.asymmetry, sweep_ms=args.sweep_ms, face_from=args.face,
                            shake_bpm=args.shake_bpm))
        except KeyboardInterrupt:
            print("Simulator stopped.")
        except ValueError as err:  # e.g. --sweep-ms out of range
            raise SystemExit(f"simulate: {err}")
        except OSError as err:
            raise SystemExit(f"Couldn't reach the server ({err}). Start it first:  python -m pulsescape serve")
    elif args.command == "analyze":
        from .recording.reader import resolve
        from .signal.analyze import analyze_series, format_analysis, load_patch_series

        rec = resolve(args.recording)
        series = load_patch_series(rec)  # read the file once for all methods
        methods = ["pos", "chrom", "green"] if args.method == "all" else [args.method]
        results = [analyze_series(series, m, name=rec.name) for m in methods]
        for line in format_analysis(results):
            print(line)
        _analyze_extras(rec, results[0], deep=args.deep)
    elif args.command == "engine-check":
        from . import enginecheck
        from .recording.reader import resolve
        from .regions import load_regions

        result = enginecheck.compare(resolve(args.recording), load_regions(), args.every)
        print("\n".join(enginecheck.format_compare(result)))
        raise SystemExit(1 if result["different"] else 0)
    elif args.command == "note":
        _note_command(args)
    elif args.command in ("recordings", "timing", "export"):
        _recording_command(args)
    elif args.command == "map":
        _map_command(args)
    elif args.command == "magnify":
        from . import magnify

        try:
            magnify.magnify_video(args.video, args.out, bpm=args.bpm, gain=args.gain, start_s=args.start,
                                  seconds=args.seconds, scale=args.scale, side_by_side=not args.magnified_only)
        except ModuleNotFoundError as err:
            raise SystemExit(f"{err}. Install it:  .venv\\Scripts\\python.exe -m pip install -r requirements.txt")
        except ValueError as err:
            raise SystemExit(f"magnify: {err}")
    elif args.command == "regions":
        from pathlib import Path

        from .regions_build import CELL_CM, build, render_preview, write_json

        data, reason = build(args.cell or CELL_CM)
        write_json(data)
        render_preview(data, reason, Path("docs/regions.png"))
        areas = [r["area_cm2"] for r in data["regions"]]
        print(f"{len(areas)} regions ({len(areas) // 2} mirror pairs), {data['cell_cm']} cm squares; "
              f"area {min(areas):.2f}-{max(areas):.2f} cm2 (median {sorted(areas)[len(areas) // 2]:.2f})")
        print("left out (triangles):", ", ".join(f"{k} {v}" for k, v in data["excluded_triangles"].items()))
        print("wrote shared/regions.json and docs/regions.png")
    elif args.command == "patches-preview":
        from pathlib import Path

        from .preview import render

        render(Path(args.out))
    elif args.command == "scans":
        from .scans import print_scans

        print_scans()
    elif args.command == "vendor":
        from .vendor import fetch_all

        fetch_all(force=args.force)
    elif args.command == "serve":
        from .app import serve

        serve(args.port)
    elif args.command == "cert":
        from . import certs

        if args.serve_ca:
            certs.serve_ca()
        else:
            info = certs.make_certificate(args.ip)
            print(f"\nCertificate ready for {', '.join(info['ips'])} (files in certs/).")
            print(r"Next, trust it on the iPhone:  .venv\Scripts\python.exe -m pulsescape cert --serve-ca")


def _recording_command(args) -> None:
    from pathlib import Path

    from .recording.reader import list_recordings, resolve
    from .timing import format_timing_report

    if args.command == "recordings":
        recs = list_recordings()
        if not recs:
            print(f"No recordings in {config.RECORDINGS_DIR}")
            return
        print(f"{'recording':<22}{'duration':>10}{'frames':>9}{'size':>10}  segments  phone")
        for r in recs:
            s = r.summary()
            dur = f"{s['duration_s'] / 60:.1f} min" if s["duration_s"] else "?"
            frames = s["frames"] if s["frames"] is not None else "?"
            print(f"{s['name']:<22}{dur:>10}{frames:>9}{s['size_mb']:>8.1f}MB  {s['segments']:>8}  {s['phone']}")
        return

    rec = resolve(args.recording)
    if args.command == "timing":
        from .phonecost import format_phone_cost, phone_cost

        report = rec.timing()
        for line in format_timing_report(report):
            print(line)
        # Where that time went on the phone, as the phone itself reported it.
        frame_ms = (report.get("interval_ms") or {}).get("p50")
        for line in format_phone_cost(phone_cost(rec.events()), frame_ms):
            print(line)
        if rec.truncated:
            print("  note: frames.bin ends with a cut-off record (server stopped mid-write); ignored")
    else:
        out = Path(args.out) if args.out else rec.dir / "frames.csv"
        rows = rec.export_csv(out)
        print(f"Wrote {rows} rows to {out}")


def _map_command(args) -> None:
    from pathlib import Path

    from .livemap import map_of_recording
    from .mapimage import render_map_png
    from .recording.reader import resolve

    rec = resolve(args.recording)
    result, _ = map_of_recording(rec, args.at)
    print(f"Pulse map of {rec.name}" + (f" at {args.at:g} s" if args.at is not None else "")
          + " (estimated, experimental; not a medical measurement)")
    if result["status"] == "no_regions":
        raise SystemExit("  This recording has no region colours (recorded before Phase 2, or with ?regions=0).")
    if result["status"] != "ok":
        raise SystemExit(f"  Not enough steady face yet: {result.get('seconds', 0):.0f} of "
                         f"{result.get('needed', 0):.0f} s needed.")
    for line in format_map(result):
        print(line)
    folder = Path(args.out) if args.out else rec.dir
    folder.mkdir(parents=True, exist_ok=True)
    for view in ("strength", "delay", "confidence", "symmetry"):
        out = render_map_png(result, folder / f"map-{view}.png", view)
        print(f"Wrote {out}")


def format_map(result: dict) -> list[str]:
    """A short plain-text summary of a map result."""
    regions = result["regions"]
    confident = [r for r in regions if (r.get("confidence") or 0) >= 0.5]
    snr = result.get("reference_snr_db")
    snr_text = "?" if snr is None else f"{snr:.1f}"
    if result.get("bpm") is None:
        lines = [f"  no heartbeat found in the whole face (reference SNR {snr_text} dB): no map"]
    else:
        lines = [f"  heart rate {result['bpm']:.1f} BPM, reference SNR {snr_text} dB, "
                 f"{result['window_s']:.0f} s window"]
    lines.append(f"  {len(confident)} of {len(regions)} regions confident (>= 0.5)")
    if confident:
        s = sorted(r["strength"] for r in confident)
        d = sorted(r["delay_ms"] for r in confident)
        lines.append(f"  strength {s[0]:.2f}-{s[-1]:.2f}% (median {s[len(s) // 2]:.2f}%), "
                     f"delay {d[0]:+.0f} to {d[-1]:+.0f} ms")
    reasons: dict[str, int] = {}
    for r in regions:
        for why in r.get("reasons") or []:
            reasons[why] = reasons.get(why, 0) + 1
    if reasons:
        lines.append("  low-confidence reasons: " + ", ".join(f"{k} ({v})" for k, v in sorted(reasons.items())))
    sym = result.get("symmetry") or {}
    if sym.get("index") is not None:
        # index = (left - right) / (left + right): negative = the subject's left side pulses more weakly.
        ratios = sorted(p["ratio"] for p in sym.get("pairs") or [] if p.get("ratio") is not None)
        err = sym.get("index_err") or 0
        if not sym.get("significant"):
            words = "no left/right difference beyond the uncertainty"
        else:
            weaker = "left" if sym["index"] < 0 else "right"
            words = f"the {weaker} side pulses more weakly"
            if ratios:
                ratio = ratios[len(ratios) // 2]
                words += f" (median left/right strength ratio {ratio:.2f} over {len(ratios)} pairs)"
        lines.append(f"  left vs right: {words}; index {sym['index']:+.2f} +/- {err:.2f}")
    return lines


if __name__ == "__main__":
    main()
