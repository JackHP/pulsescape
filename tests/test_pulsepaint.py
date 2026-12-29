"""The pulse view's drawing (web/phone/pulsepaint.js), in a real browser.

WebGL can't run in node, so this opens tests/pulsepaint_check.html in
headless Chrome or Edge (skipped if neither is installed): the page draws the
flush on the standard face shape and reads the drawn pixels back.
"""

import json
import re
import shutil
import socket
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[1]
BROWSERS = [
    r"C:\Program Files\Google\Chrome\Application\chrome.exe",
    r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
    r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
    r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
]


def find_browser():
    for path in BROWSERS:
        if Path(path).exists():
            return path
    return shutil.which("chrome") or shutil.which("chromium") or shutil.which("msedge")


@pytest.fixture(scope="module")
def result(tmp_path_factory):
    browser = find_browser()
    if not browser:
        pytest.skip("no Chrome or Edge found")
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
    # The page loads the phone's own modules, which browsers only allow over http(s).
    server = subprocess.Popen([sys.executable, "-m", "http.server", str(port), "--bind", "127.0.0.1"], cwd=REPO,
                              stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        url = f"http://127.0.0.1:{port}/tests/pulsepaint_check.html"
        for _ in range(50):
            try:
                urllib.request.urlopen(url, timeout=1).close()
                break
            except OSError:
                time.sleep(0.1)
        out = subprocess.run(
            [browser, "--headless=new", "--no-first-run", "--enable-unsafe-swiftshader",
             f"--user-data-dir={tmp_path_factory.mktemp('browser')}", "--virtual-time-budget=10000", "--dump-dom", url],
            capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=120)
    finally:
        server.terminate()
    found = re.search(r'<pre id="result">(.*?)</pre>', out.stdout, re.S)
    assert found, out.stdout[-2000:] + out.stderr[-2000:]
    data = json.loads(found.group(1).replace("&quot;", '"').replace("&amp;", "&"))
    assert data["ok"], data.get("error")
    return data


def test_low_point_of_a_beat_draws_nothing(result):
    low = result["panels"][0]
    assert all(p["rgba"] == [0, 0, 0, 0] for p in low["inner"] + low["rim"])


@pytest.mark.parametrize("panel", [1, 2])
def test_the_flush_is_drawn_where_and_as_strong_as_asked(result, panel):
    """Panel 1: every region at the high point of a beat. Panel 2: the left cheek pulsing a third as much."""
    p = result["panels"][panel]
    assert p["size"] == [720, 960]
    assert p["corner"] == [0, 0, 0, 0]  # outside the face: see-through
    tint = result["tint"]
    assert len(p["inner"]) > 10
    for probe in p["inner"]:  # at mesh corners inside the skin area
        r, g, b, a = probe["rgba"]
        assert a == pytest.approx(255 * probe["expectedOpacity"], abs=6)
        # "Premultiplied": the colour is stored already multiplied by its opacity.
        assert [r, g, b] == pytest.approx([c * a / 255 for c in tint], abs=4)
    for probe in p["rim"]:  # on the very edge a pixel may be half covered: never MORE than asked
        assert probe["rgba"][3] <= 255 * probe["expectedOpacity"] + 6


def test_a_cooled_cheek_is_drawn_weaker(result):
    full = {round(p["expectedOpacity"], 3) for p in result["panels"][1]["inner"]}
    cooled = {round(p["expectedOpacity"], 3) for p in result["panels"][2]["inner"]}
    assert full == {0.3}
    assert min(cooled) < 0.15 and max(cooled) == 0.3
