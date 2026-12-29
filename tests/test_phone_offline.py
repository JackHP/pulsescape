"""The phone's stored copy of the page (web/phone/sw.js) is always one whole version.

tests/js_phone_offline.mjs runs the real service worker in headless Chrome or Edge against a
stand-in for the PC that changes its files, loses one of them, and goes away. Found in a
review: the copy was renewed file by file as the page loaded, so a PC that went
away half-way through a load of changed code left new files stored next to old ones.

Skipped without node or without Chrome/Edge.
"""

import json
import shutil
import subprocess
from pathlib import Path

import pytest

from test_pulsepaint import find_browser

REPO = Path(__file__).resolve().parents[1]
CHANGED = ["/phone/tour.js", "/phone/cost.js", "/engine/live.js"]  # what differs between the stand-in PC's versions


@pytest.fixture(scope="module")
def story():
    browser = find_browser()
    if shutil.which("node") is None or not browser:
        pytest.skip("needs node and Chrome or Edge")
    if not (REPO / "web" / "vendor" / "mediapipe").is_dir():
        pytest.skip("face model not downloaded (web/vendor): the copy can't be made whole")
    out = subprocess.run(["node", str(REPO / "tests" / "js_phone_offline.mjs"), browser],
                         capture_output=True, text=True, encoding="utf-8", errors="replace", cwd=REPO, timeout=300)
    assert out.returncode == 0, out.stderr
    report = json.loads(out.stdout)
    assert report["problems"] == [] and report["firstStored"] is True
    return report["steps"]


def whole_store(step, version):
    """The step has exactly one store, marked whole, holding every changed file in this version."""
    assert len(step["stores"]) == 1, step["stores"]
    store = step["stores"][0]
    assert store["whole"] is True and store["versions"] == {file: version for file in CHANGED}
    return store


def test_the_first_visit_stores_a_whole_copy(story):
    store = whole_store(story["first"], 1)
    sw = (REPO / "web" / "phone" / "sw.js").read_text(encoding="utf-8")
    listed = sw.split("const FILES = [", 1)[1].split("];", 1)[0].count('"/')
    assert store["files"] == listed + 1  # every listed file, and the mark that says "whole"
    assert story["first"]["offline"] == "yes" and story["first"]["controlled"] is True


def test_an_unchanged_pc_is_only_asked_for_fingerprints(story):
    # Same store as before (same name), and no file fetched a second time for storing: the page's
    # own loads are all that reach the PC.
    assert whole_store(story["unchanged"], 1)["name"] == story["first"]["stores"][0]["name"]
    assert story["unchanged"]["getsDuringLoad"] == story["first"]["getsDuringLoad"]


def test_a_renewal_that_cannot_finish_leaves_the_copy_as_it_was(story):
    """The PC has version 2 but one file can't be fetched: the copy stays version 1 in every file."""
    assert whole_store(story["halfNew"], 1)["name"] == story["first"]["stores"][0]["name"]
    # (Meanwhile the page gets what the PC can give, and the stored file where it can't.)
    assert story["halfNew"]["served"] == {"/phone/tour.js": 2, "/phone/cost.js": 2, "/engine/live.js": 1}


def test_with_the_pc_off_the_page_comes_from_one_version(story):
    off = story["pcOff"]
    assert off["getsDuringLoad"] == 0  # nothing came from the PC
    assert off["title"] == "Pulsescape phone" and off["hasStart"] is True and off["offline"] == "yes"
    assert off["served"] == {file: 1 for file in CHANGED}  # all old: not the two new files that did arrive in step 3
    whole_store(off, 1)


def test_a_whole_new_version_replaces_the_copy(story):
    new = whole_store(story["wholeNew"], 2)
    assert new["name"] > story["first"]["stores"][0]["name"]  # a new store; the old one is gone (exactly one store)
    off = story["pcOffAgain"]
    assert off["getsDuringLoad"] == 0 and off["hasStart"] is True
    assert off["served"] == {file: 2 for file in CHANGED}
    whole_store(off, 2)


def test_out_of_the_wifis_reach_the_page_still_opens_promptly(story):
    """Outdoors the PC neither answers nor refuses: every request to it hangs.

    The page's files ask for one another, so waiting 1.5 s for each in turn took 6.1 s to
    open the page. Now only the page itself waits for the PC; once that
    has come from the copy, its files do too, at once: 1.6 s.
    """
    away = story["outOfReach"]
    assert away["hasStart"] is True and away["offline"] == "yes"
    assert away["openedMs"] is not None and away["openedMs"] < 4000, away
