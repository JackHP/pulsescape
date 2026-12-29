"""The shared look of both screens (web/ui/): the split numeral's rules, and the look's own rules.

The numeral's maths is JavaScript, tested in node (tests/js_numeral.mjs). The rest are checks on the
files themselves: the look's promises that can be read off the stylesheet and the preview pages.
"""

import re
import shutil
import subprocess
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parent.parent
UI = REPO / "web" / "ui"
UI_JS = ["web/ui/numeral.js", "web/ui/flags.js", "web/ui/reading.js", "web/viewer/recorder.js", "web/ui/preview/viewer.js",
         "web/ui/preview/phone.js", "web/viewer/pair.js", "tests/js_numeral.mjs", "tests/js_reading.mjs", "tests/js_pair.mjs",
         "experiments/ui_live_check.mjs",
         "web/phone/panel.js", "web/phone/walk.js", "web/phone/startproblem.js", "tests/js_phone_panel.mjs", "experiments/ui_phone_check.mjs",
         "experiments/ui_check_lib.mjs", "experiments/ui_walk_check.mjs", "experiments/ui_scrub_check.mjs"]
# Kept in the author's private repository only (they need the author's notes or recordings).
UI_JS += [p for p in ("experiments/ui_grade.mjs", "experiments/ui_grade_page.js", "experiments/ui_pair_check.mjs") if (REPO / p).exists()]

needs_node = pytest.mark.skipif(shutil.which("node") is None, reason="node is not installed")


@needs_node
def test_the_split_numerals_rules():
    out = subprocess.run(["node", str(REPO / "tests" / "js_numeral.mjs")], capture_output=True, text=True, timeout=60)
    assert out.returncode == 0, out.stdout + out.stderr
    assert "checks passed" in out.stdout


@needs_node
def test_from_the_servers_messages_to_the_numeral_and_the_flags():
    out = subprocess.run(["node", str(REPO / "tests" / "js_reading.mjs")], capture_output=True, text=True, timeout=60)
    assert out.returncode == 0, out.stdout + out.stderr
    assert "checks passed" in out.stdout


@needs_node
def test_before_and_after_and_how_a_weak_region_is_drawn():
    """Two faces turn together and share one colour scale; a region the server marks "weak"
    (measured well, pulses less than the rest) is drawn by its strength, not as "not trusted"."""
    out = subprocess.run(["node", str(REPO / "tests" / "js_pair.mjs")], capture_output=True, text=True, timeout=60)
    assert out.returncode == 0, out.stdout + out.stderr
    assert "checks passed" in out.stdout


@needs_node
def test_the_phones_panel_follows_the_same_rules():
    """The phone page in the new look: the estimate to the split numeral, its three flag windows,
    and the wander window's trace (web/ui/reading.js, web/phone/aim.js)."""
    out = subprocess.run(["node", str(REPO / "tests" / "js_phone_panel.mjs")], capture_output=True, text=True, timeout=60)
    assert out.returncode == 0, out.stdout + out.stderr
    assert "checks passed" in out.stdout


@needs_node
def test_every_way_start_can_fail_says_what_to_do_about_it():
    out = subprocess.run(["node", str(REPO / "tests" / "js_startproblem.mjs")], capture_output=True, text=True, timeout=60)
    assert out.returncode == 0, out.stdout + out.stderr
    assert "checks passed" in out.stdout


@needs_node
@pytest.mark.parametrize("path", UI_JS)
def test_the_scripts_parse(path):
    out = subprocess.run(["node", "--check", str(REPO / path)], capture_output=True, text=True, timeout=60)
    assert out.returncode == 0, out.stderr


def _colours(css: str) -> set[str]:
    return {c.lower() for c in re.findall(r"#[0-9a-fA-F]{6}\b", css)}


def test_the_instrument_itself_has_no_red_or_blue():
    """Colour belongs to the data: every colour in the shared look is a grey or the one brass."""
    for colour in _colours((UI / "tokens.css").read_text(encoding="utf-8")):
        r, g, b = (int(colour[i : i + 2], 16) for i in (1, 3, 5))
        spread = max(r, g, b) - min(r, g, b)
        # greys and warm off-whites have almost no spread; brass is a dull yellow (red >= green > blue)
        assert spread <= 16 or (spread <= 60 and r >= g > b), f"{colour} is a hue the instrument should not carry"


def test_both_looks_define_the_same_names():
    css = (UI / "tokens.css").read_text(encoding="utf-8")
    graphite = css.split(":root {", 1)[1].split("}", 1)[0]
    paper = css.split(':root[data-paper="1"] {', 1)[1].split("}", 1)[0]
    names = lambda block: {n for n in re.findall(r"(--[a-z-]+):\s*#", block)}  # noqa: E731
    assert names(graphite) == names(paper) and len(names(paper)) >= 10


@pytest.mark.parametrize("page", ["viewer.html", "phone.html"])
def test_each_preview_says_what_it_is_once(page):
    """One plate per screen, in the agreed words; no diagnosis wording anywhere."""
    html = (UI / "preview" / page).read_text(encoding="utf-8")
    body = html.split("<body>", 1)[1]
    for words in ("Pulsescape", "Experimental", "Estimates only", "Not a medical device"):
        assert body.count(f">{words}<") == 1, f"{page}: “{words}” should appear exactly once"
    text = (html + (UI / "preview" / page.replace(".html", ".js")).read_text(encoding="utf-8")).lower()
    for word in ("diagnos", "healthy", "abnormal", "normal range", "disease"):
        assert word not in text, f"{page}: “{word}” reads as a medical claim"
    assert "estimated heart rate" in text


def test_the_phone_preview_touches_no_camera_and_no_live_data():
    js = (UI / "preview" / "phone.js").read_text(encoding="utf-8")
    for call in ("getUserMedia", "WebSocket", "/api/"):
        assert call not in js, f"phone.js is a still with examples: it must not use {call}"


def test_the_new_viewer_sends_only_what_is_pressed():
    """It must not change what the server does by itself: it sends only what the user pressed in
    Setup, and nothing on connecting (the old viewer sent the method then; two open pages
    doing that would fight)."""
    js = (UI / "preview" / "viewer.js").read_text(encoding="utf-8")
    assert "/ws/viewer" in js and "getUserMedia" not in js
    sent = re.findall(r"\.send\(JSON\.stringify\(\{ type: \"([a-z_]+)\"", js)
    # (replay twice: the Replay key in Setup, and the slider, which replays from where it is dragged to)
    assert sorted(sent) == ["replay", "replay", "save_baseline", "set_method", "stop_replay", "use_baseline"]
    assert "start_s: at" in js
    assert js.count(".send(") == len(sent)
    assert "ws.onopen = renderSheet;" in js  # connecting sends nothing
    # demo mode opens no connection at all
    assert re.search(r"if \(DEMO\) await startDemo\(\);\s+else startLive\(\);", js)


def test_the_setup_sheet_has_the_controls_the_scripts_look_for():
    html = (UI / "preview" / "viewer.html").read_text(encoding="utf-8")
    for needed in ("scrub", "scrubber", "scrubat", "scrubend", "scrubdone"):  # the recording's slider
        assert html.count(f'id="{needed}"') == 1, needed
    for needed in ("setup", "sheet", "rec", "speed", "play", "stop", "done", "methods",  # the sheet, the replay, the method
                   "baselinesel", "baselinename", "baselinesave", "baselinenote",
                   "shapesel", "scanfile", "scanbox", "scannote", "scanactions"):  # web/viewer/scanpanel.js
        assert html.count(f'id="{needed}"') == 1, needed


def test_before_and_after_reads_the_baseline_and_changes_nothing_on_the_server():
    """The second face is drawn from the saved baseline, which the page only reads (a GET)."""
    html = (UI / "preview" / "viewer.html").read_text(encoding="utf-8")
    for needed in ("pair", "face3dbefore", "saybefore", "saynow"):
        assert html.count(f'id="{needed}"') == 1, needed
    js = (UI / "preview" / "viewer.js").read_text(encoding="utf-8")
    assert "/api/baselines/" in js and "encodeURIComponent(name)" in js
    assert not re.search(r"fetch\([^)]*,\s*\{", js)  # no fetch with options of its own: every fetch here is a plain read
    assert "sharedRange(" in js and "linkTurns(" in js  # one scale for both faces; they turn together


def test_the_new_phone_page_has_every_part_the_measuring_script_writes_to():
    """web/phone/next.html is laid out anew, but the SAME script measures (main.js): every element
    it looks up by name must be there, once. A missing one would stop the page on the iPhone."""
    main = (REPO / "web" / "phone" / "main.js").read_text(encoding="utf-8")
    html = (REPO / "web" / "phone" / "next.html").read_text(encoding="utf-8")
    wanted = set(re.findall(r'\$\("([a-z0-9-]+)"\)', main)) | set(re.findall(r'setText\("([a-z0-9-]+)"', main))
    assert len(wanted) > 40
    for name in sorted(wanted):
        assert html.count(f'id="{name}"') == 1, name
    assert 'data-look="new"' in html and html.index('src="main.js"') < html.index('src="panel.js"')
    # the measuring script draws nothing on the person there unless asked, and leaves the search frame to the panel
    assert "let showDots = !NEW_LOOK;" in main and "if (searching && !NEW_LOOK) drawAimFrame(" in main


def test_the_new_phone_page_says_what_it_is_once_and_claims_nothing_medical():
    html = (REPO / "web" / "phone" / "next.html").read_text(encoding="utf-8")
    body = html.split("<body", 1)[1]
    for words in ("Pulsescape", "Experimental", "Estimates only", "Not a medical device"):
        assert body.count(f">{words}<") == 1, words
    assert "Measure only people who know and agree." in body
    text = (html + (REPO / "web" / "phone" / "panel.js").read_text(encoding="utf-8")).lower()
    for word in ("diagnos", "healthy", "abnormal", "normal range", "disease"):
        assert word not in text, word
    assert "estimated heart rate" in text
    # the panel only draws: it opens no camera and no connection of its own
    panel = (REPO / "web" / "phone" / "panel.js").read_text(encoding="utf-8")
    for call in ("getUserMedia", "WebSocket", "fetch("):
        assert call not in panel, call


def test_the_phone_preview_holds_no_picture_of_a_person():
    html = (UI / "preview" / "phone.html").read_text(encoding="utf-8")
    assert "<img" not in html and "<video" not in html
