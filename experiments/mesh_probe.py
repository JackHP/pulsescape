"""What did each way of feeding the face mesh do to the mesh itself? For a recording made with
the phone page's automatic run (?tour, or ?tour=mesh: web/phone/tour.js, meshfeed.js).

    .venv/Scripts/python.exe experiments/mesh_probe.py <recording>

`pulsescape timing <recording>` says what each mode COST. This says what each mode GAVE, mode
by mode, from the numbers the recording holds anyway:

  face found      share of the frames in which the mesh found a face;
  points moved    how far the mesh's points moved from one frame to the next, in pixels of the
                  full picture (the median frame). While you hold still this is mostly the
                  mesh's own trembling: the smaller, the steadier the skin regions sit;
  among themselves  the same after taking out the movement all points share (the head or the
                  hand moving): what is left is the mesh changing shape, which is all tremble;
  region size     pixels in the middle skin region (should not change between the modes);
  the phone's own estimate: how many it gave in that mode, their middle rate and how sure.

A cheaper way of feeding the mesh is only a gain if these stay as they are.
"""
import sys
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from pulsescape.recording.reader import resolve  # noqa: E402


def main(name: str) -> None:
    rec = resolve(name)
    marks = [e["message"] for e in rec.events() if (e.get("message") or {}).get("type") == "tour"]
    if not marks:
        print(f"{rec.name}: no automatic run in this recording (open the phone page with ?tour or ?tour=mesh)")
        return
    estimates = [e["message"] for e in rec.events() if (e.get("message") or {}).get("type") == "local_estimate"]
    # Each mode lasts from its mark to the next one (times on the phone's clock, like the frames').
    spans = [(a, b["t_ms"]) for a, b in zip(marks, marks[1:]) if not a.get("finished")]
    frames = list(rec.frames())
    print(f"{rec.name}: {len(spans)} modes, {marks[0].get('seconds_each')} s each")
    print(f"  {'mode':<50}{'frames':>7}{'face':>7}{'points moved':>14}{'among themselves':>18}{'region px':>11}   own estimate")
    for mark, end in spans:
        # The first second of a mode is left out: the mesh may need a moment after the switch.
        inside = [f for f in frames if mark["t_ms"] + 1000 <= f.t_callback_ms < end]
        found = [f for f in inside if f.face_found]
        moved, shape = [], []
        for a, b in zip(found, found[1:]):
            if b.frame_index != a.frame_index + 1:
                continue  # not neighbours: a frame is missing between them
            size = np.array([a.width, a.height], dtype=float)
            step = (b.landmarks[:, :2] - a.landmarks[:, :2]) * size  # pixels
            moved.append(np.median(np.linalg.norm(step, axis=1)))
            shape.append(np.median(np.linalg.norm(step - step.mean(axis=0), axis=1)))
        counts = [np.median(f.region_count) for f in found if len(f.region_count)]
        own = [e for e in estimates if mark["t_ms"] + 1000 <= e["t_ms"] < end and e.get("bpm") is not None]
        rates = [e["bpm"] for e in own]
        sure = [e["sure"] for e in own if e.get("sure") is not None]
        said = (f"{len(own)} given, middle {np.median(rates):.1f}, sure {np.median(sure):.2f}" if own and sure
                else f"{len(own)} given")
        label = f"{mark.get('step')}: {mark.get('name')}"
        if not inside:
            print(f"  {label:<50}{0:>7}")
            continue
        print(f"  {label:<50}{len(inside):>7}{len(found) / len(inside):>7.0%}"
              f"{(np.median(moved) if moved else float('nan')):>11.2f} px{(np.median(shape) if shape else float('nan')):>15.2f} px"
              f"{(np.median(counts) if counts else float('nan')):>11.0f}   {said}")


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    main(sys.argv[1])
