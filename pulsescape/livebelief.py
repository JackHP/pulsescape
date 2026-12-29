"""Live, from the skin regions: a best-guess heart rate, and whether a rate is believable.

The window pipeline (pipeline.py) proposes a rate from the three patches,
and gives none when a patch is missing or the colour jumps: hand-held that
is nearly always. Two things are added here, both from the face's ~84 skin
regions:

  1. A best guess (signal/clean.py + signal/track.py): a cleaned pulse trace
     from all regions, and a tracker that follows the rate through the last
     minute instead of judging 10 seconds alone. It keeps going through lost
     regions and jumps. The display tries its best and shows a rate whenever
     one can be found, labelled with how sure it is, instead of staying blank.
  2. A check (confidence/believe.py): does a proposed rate have blood's
     colours, do all parts of the face show it in step, is it not the rhythm
     of the face's own movement?

What is shown (`shown` below): the NUMBER is the tracker's rate whenever there
is one. On six recordings with a reference rate it was the most accurate
number in every one, and the 10 s reading never beat it (from 30 s on: within
3 a minute of the reference in 79% of moments against 72% for "10 s reading
first", within 5 in 92% against 89%). The 10 s reading still decides the first
WORD:
  clear       the 10 s reading stands out of the noise, is believed, AND
              agrees with the tracker's rate (two methods, one answer)
  likely      the tracker is sure of its rate (LIKELY_FROM)
  best guess  shown anyway, with the main doubt in plain words
  (no rate)   only when there is none: no face now, or too little measured yet

"likely" goes by the tracker's own sureness alone. It once also needed the
check's yes, and the check doubted whole recordings whose number was right:
one in low light (blue too dark to show blood's colours), the hand-held
telephoto ones. Measured on seven recordings with a reference rate (254
moments): where the tracker is at least 0.7 sure the number is within 3 a
minute of the reference in 85% of moments and within 5 in 96% (worst miss 7),
below that in 48% and 64%; and once it is sure, the check's yes or no changes
little (at 0.8 sure: 90% within 3 with a yes, 79% with a no). The words after
the change: clear 34% of moments (87% within 3 / 98% within 5), likely 37%
(82% / 95%; before: 14% of moments, 67% / 83%), best guess 29% (45% / 59%;
before: 52% of moments, 65% / 78%). The guard against "sure and wrong": on
hand-held clips with a pulse of known rate added the tracker was 0.7 sure in
none of 460 answers, so of no wrong one; on the still clips in 74% of answers,
all of them right. The threshold is a round figure from seven recordings with
one reference number each, not a law. The check still decides "clear", and its
objection is the doubt shown with a best guess.

Tried and dropped: starting the buffer afresh when the face's
size in the picture jumps (a zoom, another lens), because the tracker holds
on to a stale rate for 15-25 s after a zoom. On the six recordings it only
turned wrong moments into blank ones, plus one wild first guess after each
restart: the share of moments with a right number did not move (64%
against 65% within 3 a minute, all moments counted). Also tried and dropped:
leaving the few frames of a zoom step out, so that the step is not taken
for the face swaying (70% against 71% within 3, the words unchanged).

A switch between the front and the rear camera (hub.phone_camera_switch)
empties the buffer: the picture then shows another view, usually another
face, and the tracker would go on showing the old one's rate (measured on
two recordings that start on the front camera: for about 18 s).

Per session this keeps the last minute of: each region's colour (regions
not measured in a frame stay empty: a face partly out of the picture still
counts), where the face is in the picture, and whether a face was found.
Same door rules as the other live buffers: frames with bad, repeated or
out-of-order times are refused, and a big jump backwards (the phone's clock
restarted) empties the buffer.

A source without skin regions (a recording from before Phase 2, a phone
page opened with ?regions=0) can't be judged or tracked: the display then
falls back to the window pipeline alone, and says so.

Estimates from an experimental setup; nothing here is a medical measurement.
"""

from __future__ import annotations

import math
from collections import deque
from dataclasses import dataclass

import numpy as np

from .confidence import believe
from .frame import Frame
from .regions import Region
from .signal import clean, track
from .signal.analyze import FACE

BUFFER_S = 60.0  # how far back the tracker can look
CLOCK_RESET_MS = 1000.0
FACE_LOST_S = 1.0  # as the window pipeline: no rate is shown once the face has been gone this long
MIN_MEASURED = 0.5  # a best guess needs at least half of the last 10 s measured
LIKELY_FROM = 0.7  # tracker confidence from which its rate is called "likely" (see the top of this file)
NOT_SETTLED = "the rate followed over time has not settled yet"
AGREE_BPM = 3.0  # the 10 s reading "agrees" with the tracker within this many a minute
NOT_CHECKED = "not checked: this source sends no skin-region colours"


def facing_of(msg: dict | None) -> str | None:
    """Which way the camera faces ("user" = front, "environment" = rear) according to a phone
    message: the hello (its "camera") or a camera_switch (its "settings"). None = not said."""
    msg = msg or {}
    described = msg.get("settings") if msg.get("type") == "camera_switch" else msg.get("camera")
    facing = (described or {}).get("facingMode")
    return facing if isinstance(facing, str) and facing else None


def another_view(before: str | None, after: str | None) -> bool:
    """Does a camera switch show another view? Yes when the facing changed (front <-> rear: the
    holder's face against the subject's), and when it can't be told. A switch on the same side
    (another picture size, another rear lens) keeps what was learned: measured on a recording
    with such a switch, starting afresh there only cost 5 s without a rate."""
    return before is None or after is None or before != after


@dataclass
class BeliefSnapshot:
    t_ms: np.ndarray  # (N,)
    rgb: np.ndarray  # (N, R, 3), NaN where a region was not measured
    count: np.ndarray  # (N, R)
    face: np.ndarray  # (N,) bool
    eyes: np.ndarray  # (N, 4, 2), NaN without a face
    move: np.ndarray  # (N, 4) track.face_movement per frame, NaN without a face
    aspect: float  # picture height / width
    with_regions: int  # frames that carried colours for our regions


class LiveBelief:
    def __init__(self, regions: list[Region], buffer_s: float | None = BUFFER_S):
        """buffer_s: how far back the buffer reaches; None = keep everything (for looking at a
        whole recording afterwards: deepcheck.py)."""
        self.regions = regions
        self.side = [r.side for r in regions]
        self.centre_y = np.array([r.centre[1] for r in regions], np.float64)
        self.buffer_s = buffer_s
        self._frames: deque = deque(maxlen=None if buffer_s is None else int(buffer_s * 120))
        self._last_t: float | None = None
        self._aspect = 16 / 9
        # Does this source measure OUR regions? Set by the hub, as for the pulse map.
        self.regions_ok: bool | None = None

    def add(self, frame: Frame) -> bool:
        """Add a frame. False if refused (bad, repeated or out-of-order timestamp)."""
        t = float(frame.timestamp_ms)
        if not math.isfinite(t):
            return False
        if self._last_t is not None and t <= self._last_t:
            if t < self._last_t - CLOCK_RESET_MS:
                self._frames.clear()  # the phone's clock restarted
            else:
                return False
        r = len(self.regions)
        rgb = np.asarray(getattr(frame, "region_rgb", np.zeros((0, 3))), np.float64)
        count = np.asarray(getattr(frame, "region_count", np.zeros(0)), np.float64)
        lm = frame.landmarks
        face = bool(frame.face_found and lm is not None and len(lm) > max(*believe.EYE_POINTS, 263))
        eyes, move = np.full((4, 2), np.nan), np.full(4, np.nan)
        if face:
            lm = np.asarray(lm, np.float64)
            eyes, move = lm[list(believe.EYE_POINTS), :2], track.face_movement(lm)
            if not (np.isfinite(eyes).all() and np.isfinite(move).all()):  # a broken landmark: treat as no face
                face, eyes, move = False, np.full((4, 2), np.nan), np.full(4, np.nan)
            elif frame.width and frame.height:
                self._aspect = frame.height / frame.width
        shaped = face and rgb.shape == (r, 3) and count.shape == (r,)
        if shaped:
            # A region counts as measured when it has pixels and a real, positive colour.
            measured = (count > 0) & np.isfinite(rgb).all(axis=1) & (rgb > 0).all(axis=1)
            rgb = np.where(measured[:, None], rgb, np.nan)
            count = np.where(measured, count, 0)
        else:
            rgb, count = np.full((r, 3), np.nan), np.zeros(r)
        self._frames.append((t, rgb, count, face, eyes, move, bool(shaped)))
        self._last_t = t
        while self.buffer_s is not None and self._frames and t - self._frames[0][0] > self.buffer_s * 1000:
            self._frames.popleft()
        return True

    def new_picture(self) -> None:
        """The camera was switched: forget what was learned, it belongs to the old picture.

        Often the old picture was another face altogether (the front camera sees the holder,
        the rear one the subject). Measured on two recordings that start on the
        front camera: without this the tracker went on showing the rate it had found before
        the switch for about 18 s into the new picture.
        """
        self._frames.clear()  # (the last frame's time is kept: the clock goes on)

    def snapshot(self) -> BeliefSnapshot:
        """A copy for the worker thread (new frames can't change it mid-computation)."""
        frames = list(self._frames)
        r = len(self.regions)
        if not frames:
            return BeliefSnapshot(np.zeros(0), np.zeros((0, r, 3)), np.zeros((0, r)), np.zeros(0, bool),
                                  np.zeros((0, 4, 2)), np.zeros((0, 4)), self._aspect, 0)
        t, rgb, count, face, eyes, move, shaped = zip(*frames)
        return BeliefSnapshot(np.array(t), np.array(rgb), np.array(count), np.array(face, bool), np.array(eyes),
                              np.array(move), self._aspect, int(sum(shaped)))

    def _checkable(self, snap: BeliefSnapshot) -> bool:
        return self.regions_ok is not False and snap.with_regions > 0

    def judge(self, snap: BeliefSnapshot, bpm) -> dict | None:
        """Is `bpm` believable on the last 10 s of this snapshot? The verdict (believe.verdict), or
        None = can't be checked."""
        if not self._checkable(snap):
            return None
        with np.errstate(invalid="ignore", divide="ignore"):  # empty regions are NaN on purpose
            scores = believe.evidence(snap.t_ms / 1000.0, snap.rgb, snap.count, snap.face, snap.eyes, bpm,
                                      side=self.side, centre_y=self.centre_y, aspect=snap.aspect)
        return believe.verdict(scores, bpm)

    def guess(self, snap: BeliefSnapshot) -> dict | None:
        """The tracker's rate "now", with its verdict; None when there is nothing to go on.

        Nothing to go on: no skin regions from this source, no face in the last FACE_LOST_S
        (an old rate is never shown as current), or under half of the last 10 s measured.
        """
        if not self._checkable(snap) or len(snap.t_ms) < 2:
            return None
        t = snap.t_ms / 1000.0
        usable = snap.face & ((snap.count > 0).mean(axis=1) >= track.P["min_fraction"])
        if not usable.any() or t[-1] - t[usable][-1] > FACE_LOST_S:
            return None
        trace, weight = clean.clean_trace(t, snap.rgb, snap.count)
        found = track.follow(t, trace, weight, snap.face, usable, snap.move, snap.aspect)
        if found is None or found["measured"] < MIN_MEASURED:
            return None
        return {
            "bpm": round(found["bpm"], 1),
            "confidence": round(found["confidence"], 2),
            "settled": round(found["settled"], 2),  # how much the tracker has made up its mind
            "measured": round(found["measured"], 2),  # share of the last 10 s measured
            "sway": round(found["sway"], 2),  # 1 = the face did not sway at this rate
            "belief": self.judge(snap, found["bpm"]),
        }


def add_belief(result: dict, belief: LiveBelief | None, snap: BeliefSnapshot | None) -> dict:
    """Complete a results message (pipeline.compute's) with what the regions say.

    result["belief"]  the verdict on the window pipeline's whole-face rate; None when there is no
                      such rate or the source can't be checked (result["belief_note"] then says
                      why, if there was a rate).
    result["guess"]   the tracker's best guess (LiveBelief.guess), or None.
    result["shown"]   what a page should show: see `shown`.
    """
    result["belief"] = None
    result["guess"] = belief.guess(snap) if belief is not None and snap is not None else None
    face = (result.get("series") or {}).get(FACE) or {}
    if result.get("status") == "ok" and result.get("valid") and face.get("bpm") is not None:
        verdict = belief.judge(snap, face["bpm"]) if belief is not None and snap is not None else None
        if verdict is None:
            result["belief_note"] = NOT_CHECKED
        result["belief"] = verdict
    result["shown"] = shown(result)
    return result


def clarity(snr_db, belief: dict | None) -> tuple[str | None, str | None]:
    """The word for the window pipeline's rate on its own, and why when it is "unclear".

    clear    stands out from the noise (3 dB or more) and is believed
    weak     believed, but barely above the noise (0 to 3 dB)
    unclear  more noise than pulse, or it stands out but is not believed
    A source that can't be checked (belief None) is judged on the noise figure alone.
    """
    if snr_db is None:
        return None, None
    if snr_db < 0:
        return "unclear", "more noise than pulse"
    if belief is not None and not belief.get("believed"):
        return "unclear", belief.get("reason") or "not believable as a pulse"
    return ("clear" if snr_db >= 3 else "weak"), None


def shown(result: dict) -> dict:
    """The one rate a page shows, the word that goes with it, and the main doubt.

    {"bpm", "word", "why", "source"}: word is "clear", "likely", "best guess", "weak" or
    "unclear" (the last two only for a source without regions, where there is no tracker);
    bpm None = no rate at all, with the window pipeline's problem in "why". source: "tracker"
    whenever the tracker has a rate (see the top of this file for why), else "window" (the 10 s
    window pipeline, for a source without regions).
    """
    face = (result.get("series") or {}).get(FACE) or {}
    windowed = result.get("status") == "ok" and result.get("valid") and face.get("bpm") is not None
    word = why = None
    if windowed:
        word, why = clarity(face.get("snr_db"), result.get("belief"))
    guess = result.get("guess")
    if guess is not None:
        if word == "clear" and abs(face["bpm"] - guess["bpm"]) <= AGREE_BPM:
            return {"bpm": guess["bpm"], "word": "clear", "why": None, "source": "tracker"}
        if guess["confidence"] >= LIKELY_FROM:
            return {"bpm": guess["bpm"], "word": "likely", "why": None, "source": "tracker"}
        # A best guess: the tracker is not sure. The doubt shown is the check's objection to
        # this rate if it has one, else whichever part of the tracker's sureness is lowest.
        verdict = guess.get("belief")
        doubt = None if verdict and verdict.get("believed") else (verdict or {}).get("reason")
        if doubt is None:
            parts = {believe.REASONS["motion"]: guess["sway"], believe.REASONS["coverage"]: guess["measured"],
                     NOT_SETTLED: guess["settled"]}
            doubt = min(parts, key=parts.get)
        return {"bpm": guess["bpm"], "word": "best guess", "why": doubt, "source": "tracker"}
    if windowed and word is not None:
        return {"bpm": face["bpm"], "word": word, "why": why, "source": "window"}
    return {"bpm": None, "word": None, "why": result.get("problem"), "source": None}
