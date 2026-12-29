// Node check of the phone's per-frame stopwatch (web/phone/cost.js) with a made-up clock.
// Prints one JSON line for tests/test_phone_cost.py.
import { LAPS, LoopCost } from "../web/phone/cost.js";

let clock = 1000;
const cost = new LoopCost(() => clock);
const empty = cost.take(); // no frame finished yet: nothing to report

// Frame 1, a face: every lap takes a known time.
const frame = (laps, face, extra = 0) => {
  cost.begin(clock);
  for (const [lap, ms] of Object.entries(laps)) {
    clock += ms;
    cost.lap(lap);
  }
  clock += extra; // time after the last lap, before the frame is done
  cost.end(face);
  clock += 10; // between frames: not counted
};
frame({ copy: 1, mesh: 8, shapes: 0.5, read: 2, average: 1.5, send: 0.5, draw: 3 }, true);
// Frame 2, no face: only some laps happen, and a millisecond belongs to no lap.
frame({ copy: 1, mesh: 6, send: 0.5, draw: 0.5 }, false, 1);
cost.lap("mesh"); // a lap outside a frame: ignored
cost.end(true); // an end without a beginning: ignored
const first = cost.take({ view: "pulse", maths: true });

// Counting starts anew after a report.
frame({ copy: 2, mesh: 10 }, true);
const second = cost.take({ view: "dots" });

// A frame that began but threw before its end does not spoil the next one.
cost.begin(clock);
clock += 500;
frame({ copy: 1, mesh: 1 }, true);
const third = cost.take();

console.log(JSON.stringify({ laps: LAPS, empty, first, second, third }));
