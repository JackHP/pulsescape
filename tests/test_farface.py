"""A face far away: the face finder is shown cut-outs of the picture (web/phone/farface.js).

The mesh's finder sees whatever picture it is given shrunk to 128 x 128, so in a 720 x 1280
picture a face under about 16% of the width is not found, however sharp it is (outdoors, at full
zoom: found at about 30 m, not at 40 m). FaceSearch therefore shows the finder square cut-outs
of the picture while the whole picture shows no face: around the middle down to 64 pixels a
side, and squares covering the whole picture in turn ("sweep"); a tap on the preview makes it
look only there. The points are shifted back to fractions of the whole picture. Tested here in
Node with a stand-in for the mesh that finds a face only if it lies inside the picture shown and
is at least a tenth of its side wide, which is what the real model did
(experiments/far_face.mjs: needs a picture of a face, which the repository does not hold).
"""

import json
import shutil
import subprocess
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parent.parent
pytestmark = pytest.mark.skipif(shutil.which("node") is None, reason="node not installed")


@pytest.fixture(scope="module")
def js():
    out = subprocess.run(["node", str(REPO / "tests" / "js_farface.mjs")], capture_output=True, text=True, check=True, cwd=REPO,
                         encoding="utf-8")
    return json.loads(out.stdout)


def sq(x, y, side):
    return {"x": x, "y": y, "side": side}


def test_the_places_tried_are_the_whole_picture_then_ever_smaller_squares(js):
    w = js["windows"]
    assert js["constants"]["MIN_SIDE"] == 64
    # Upright 720 x 1280: whole, squares around the middle halving down to 90 px (45 would be under 64), then top and bottom.
    assert w["720x1280"] == [None, sq(0, 280, 720), sq(180, 460, 360), sq(270, 550, 180), sq(315, 595, 90), sq(0, 0, 720), sq(0, 560, 720)]
    assert w["1280x720"] == [None, sq(280, 0, 720), sq(460, 180, 360), sq(550, 270, 180), sq(595, 315, 90), sq(0, 0, 720), sq(560, 0, 720)]
    # Larger pictures allow more halvings (0 = the whole picture; the last two are the ends).
    assert w["1080x1920"] == [0, 1080, 540, 270, 135, 67, 1080, 1080]
    assert w["2160x3840"] == [0, 2160, 1080, 540, 270, 135, 67, 2160, 2160]
    assert w["100x100"] == [None, sq(0, 0, 100)] and w["50x50"] == [None]  # too small a picture for any cut-out


def test_the_sweep_covers_the_whole_picture_with_overlapping_squares(js):
    sweep = js["sweeps"]
    assert sweep["side"] == 180 and sweep["count"] == 98  # a quarter of the shorter side; 7 across, 14 down
    assert sweep["uncovered"] == 0  # every pixel lies in some square
    assert sweep["notInside"] == 0  # and a face up to half a square wide lies wholly inside one, wherever it is
    assert sweep["first"][0] == sq(270, 540, 180)  # nearest the middle first
    assert sweep["big"] == [98, 540]  # a larger picture: as many squares, each larger
    assert sweep["tiny"] == 0  # squares under 64 px would be no use


def test_points_found_in_a_cut_out_become_fractions_of_the_whole_picture(js):
    # Cut-out: 360 pixels from (180, 460) of 720 x 1280. Its corners and a point inside:
    assert js["mapped"] == [
        {"x": 0.25, "y": 0.359375, "z": 0.05},  # (0, 0) of the cut-out = pixel (180, 460)
        {"x": 0.75, "y": 0.640625, "z": -0.1},  # (1, 1) = pixel (540, 820); depth is in x's unit, so halved like x
        {"x": 0.5, "y": 0.4296875, "z": 0.0},
    ]
    assert js["untouched"] == [{"x": 0.3, "y": 0.4, "z": 0.1}]  # no cut-out: nothing changes
    assert js["noFace"] == []


def test_with_nobody_there_the_middle_places_and_the_sweep_take_turns(js):
    c = js["constants"]
    middle = [side for side in (0, 720, 360, 180, 90, 720, 720) for _ in range(c["FRAMES_EACH"])]  # 0 = the whole picture
    one_round = middle + [180] * (c["SWEEP_PER_ROUND"] * c["SWEEP_EACH"])
    sides = js["empty"]["sides"]
    assert len(one_round) == js["empty"]["roundFrames"] == 28  # about a second at 30 frames a second
    assert sides == (one_round * 3)[: len(sides)]
    assert js["empty"]["notes"] == []  # nothing found, nothing noted in the recording
    assert js["empty"]["aimAt"] == sq(315, 595, 90)  # the dashed square on the preview: the smallest place
    assert js["empty"]["allSweptAt"] < 200  # every square of the sweep has had its turn within 7 s


def test_a_face_too_small_for_the_whole_picture_is_found_in_a_cut_out(js):
    sizes = js["sizes"]
    each = js["constants"]["FRAMES_EACH"]
    # Large enough for the whole picture: found at once, there, and nothing else is ever tried.
    for width in ("300", "160", "130"):
        assert sizes[width]["wholeOnly"] and sizes[width]["foundAfter"] == 0 and sizes[width]["foundIn"] == 0
    # Smaller and smaller, in the middle of the picture: each found in the first square it is a tenth of, and kept.
    for width, square, places_before in (("112", 720, 1), ("84", 720, 1), ("60", 360, 2), ("40", 360, 2), ("20", 180, 3), ("10", 90, 4)):
        found = sizes[width]
        assert not found["wholeOnly"] and found["foundIn"] == square and found["foundAfter"] == places_before * each
        assert found["lost"] == 0
    assert sizes["6"]["foundAfter"] == -1  # under a tenth of the smallest square: not found, the round goes on
    # The recording is told once where the face was found.
    note = sizes["84"]["notes"][0][1]
    assert len(sizes["84"]["notes"]) == 1 and note["found_in"] == sq(0, 280, 720)
    assert note["face_px"] == 84 and note["picture"] == [720, 1280] and note["pointed"] is False


def test_a_small_face_anywhere_in_the_picture_is_found_by_the_sweep(js):
    for where in ("lowLeft", "topRight", "corner", "midRight"):
        found = js["anywhere"][where]
        assert 0 <= found["foundAfter"] < 200 and found["lost"] == 0, where  # within 7 s, and then kept
    assert js["anywhere"]["midRight"]["foundAfter"] < 30  # nearer the middle, sooner


def test_a_very_small_face_is_found_where_the_owner_points(js):
    """A tap on the preview: the search looks only there, the smallest square first."""
    p = js["pointing"]
    assert p["before"] == 0  # 12 px wide and not in the middle: neither the middle squares nor the sweep find it
    assert p["foundAfter"] == 0 and p["lost"] == 0 and p["in"] == sq(115, 945, 90)  # the tap was 10 px off: no matter
    assert p["placesAtSpot"] == [90, 180, 360, 720, 0] and p["sweepWhilePointed"] == 0
    assert p["note"]["pointed"] is True and p["note"]["face_px"] == 12


def test_a_tap_where_nobody_is_any_more_stops_limiting_the_search(js):
    # Seen in a real telephoto take: tapped at 165 m, then the person walked towards the
    # camera, and the page went on looking only where the tap had been.
    m = js["movedOn"]
    assert js["widenAfter"] >= 150  # some seconds: a face that blinks out for a moment keeps its spot
    assert m["before"] == {"found": 0, "widened": False, "sweep": 0, "letGo": False}  # until then, only the spot
    # then found elsewhere in the picture within some seconds (the spot's squares are still looked
    # at first in every round, so a face away from it takes a little longer than without a tap)
    assert 0 <= m["foundAfter"] < 240
    assert m["pointedNow"] is False and m["widenedNow"] is False and m["sweepNow"] > 0  # the usual search again
    assert m["letGo"] is True and m["letGoAgain"] is False  # the page is told, once


def test_a_pointed_face_that_shows_again_where_it_was_keeps_its_spot(js):
    c = js["cameBack"]
    assert c["widenedMeanwhile"] is True and c["stillLooksAtSpot"] is True
    assert 0 <= c["foundAfter"] < 120 and c["lost"] == 0
    assert c["pointedNow"] is True and c["widenedNow"] is False and c["letGo"] is False
    assert js["windows"]["atSpot"] == [sq(555, 155, 90), sq(510, 110, 180), sq(360, 20, 360), sq(0, 0, 720), None]
    assert js["windows"]["atCorner"][:2] == [sq(0, 0, 90), sq(0, 0, 180)]  # a tap at the picture's corner: squares inside the picture


def test_pointing_takes_the_search_off_something_wrongly_followed(js):
    wrong = js["wrong"]
    assert all(entry == [0, 1] for entry in wrong["before"])  # the large thing in the middle, in the whole picture
    assert wrong["after"] == [[90, 1]] * 4 and wrong["following"] == 20 and wrong["lostAfterPointing"] == 0  # at once the small face
    assert js["everywhere"] == {"at20": [0, 1], "following": 200}  # "Look everywhere": the whole picture first again


def test_a_face_found_in_the_whole_picture_changes_nothing(js):
    assert js["large"]["places"] == [0] and js["large"]["found"] == 100
    assert len(js["large"]["notes"]) == 1 and js["large"]["notes"][0][1]["found_in"] is None


def test_the_cut_out_stays_put_until_the_face_nears_its_edge(js):
    """The mesh follows a face by where it was in the last picture given: a cut-out that moved every frame would shake it off."""
    walking = js["walking"]
    assert walking["lost"] == 0 and walking["lastFound"] == 1
    # Found in the middle 360 square; 80 frames of walking later the cut-out is laid around the face (4 x its width), once.
    assert [(n[1], n[2]) for n in walking["notes"]] == [(sq(180, 460, 360), sq(180, 460, 360)), (sq(180, 460, 360), sq(361, 520, 240))]
    # A face walking into the picture's corner: followed all the way, and once there the cut-out lies still.
    corner = js["corner"]
    assert corner["lost"] == 0 and corner["notesAfterArriving"] == 0 and corner["window"] == sq(520, 1075, 200)


def test_a_face_coming_closer_goes_back_to_the_whole_picture(js):
    closer = js["closer"]
    assert closer["lost"] == 0 and closer["last"] == [0, 1]  # in the end: the whole picture, face found
    assert [n[1:] for n in closer["notes"]] == [[360, 360], [360, 0]]


def test_after_a_loss_the_place_where_the_face_was_is_tried_first(js):
    hold = js["constants"]["HOLD_FRAMES"]
    log = js["blink"]["log"]  # frames 38..55; the face is gone for frames 40..44
    assert log[:2] == [[0, 1], [0, 1]]
    assert log[2 : 2 + hold] == [[0, 0]] * hold  # a few frames more in the whole picture
    assert log[2 + hold] == [560, 0]  # then the square around where it was (a face of 140 px: 560 px a side)
    assert all(entry == [560, 1] for entry in log[3 + hold :])  # found there again, and it stays
    assert js["blink"]["notes"][1][1] == sq(160, 20, 560)
    # Gone for good: the same, and then the round from its beginning (the whole picture, the middle square ...).
    assert js["gone"] == [[0, 1]] * 2 + [[0, 0]] * hold + [[560, 0]] * hold + [[0, 0]] * 2 + [[720, 0]] * 2


def test_a_larger_camera_picture_is_searched_the_same_way(js):
    assert js["big"]["foundIn"] == [540, 1] and js["big"]["foundAfter"] == 6  # 84 px of 2160: the third square
    # Another camera, another picture size: the search starts afresh in the whole picture, and forgets the tap.
    before, after = js["resized"]["before"], js["resized"]["after"]
    assert before == {"current": sq(55, 55, 90), "spot": {"x": 100, "y": 100}}
    assert after == {"current": None, "spot": None}
    assert js["resized"]["tried"] == [0, 1080, 540, 270, 135, 67, 1080, 1080]


def test_the_mesh_is_shown_the_cut_out_pixel_for_pixel(js):
    """web/phone/meshfeed.js: the camera picture's square is drawn unscaled into a canvas of its own, and that is what the model sees."""
    feed = js["feed"]
    assert feed["calls"] == [
        ["video", None, None, 1],  # no cut-out: the camera picture itself, as before
        ["cut", 360, 360, 2], ["cut", 720, 720, 3],  # a cut-out: a canvas of exactly its size
        ["frame", 720, 1280, 4],  # the comparing feeds (?mesh=canvas ...) take no cut-out
    ]
    # drawImage(video, sx, sy, sw, sh, 0, 0, sw, sh): same size in and out, so nothing is enlarged or blurred.
    assert feed["drawn"] == [["video", 180, 460, 360, 360, 0, 0, 360, 360, 360, 360], ["video", 0, 280, 720, 720, 0, 0, 720, 720, 720, 720]]
    assert feed["viaWhole"] == {"x": 0.5, "y": 0.5, "z": 0.1}
    assert feed["viaCut"] == {"x": 0.5, "y": 0.5, "z": 0.05}  # the middle of the middle square is the middle of the picture
    assert feed["otherFeed"] == {"x": 0.5, "y": 0.5, "z": 0.1}
