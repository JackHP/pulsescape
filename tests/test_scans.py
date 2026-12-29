"""The pulse on a 3D scan of your own face.

Here: receiving and keeping scans (pulsescape/scans.py), the pages, the files
that read .glb, and the JavaScript maths (tests/js_scanface.mjs, run in node).
What needs a real browser and a face (finding the face on a scan) is checked
by experiments/scan_check.mjs, not here.
"""

from __future__ import annotations

import json
import re
import shutil
import struct
import subprocess
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from pulsescape import config, scans, vendor
from pulsescape.app import create_app

REPO = Path(__file__).resolve().parents[1]
needs_node = pytest.mark.skipif(shutil.which("node") is None, reason="node not installed")
SCAN_JS = ["web/viewer/scanface.js", "web/viewer/scanfit.js", "web/viewer/scanpanel.js", "web/scan/scan.js", "tests/js_scanface.mjs"]


def tiny_glb(version: int = 2, lie_about_length: int = 0) -> bytes:
    """The smallest file that is a GLB: the 12-byte header and one JSON part."""
    text = json.dumps({"asset": {"version": "2.0"}}).encode()
    text += b" " * (-len(text) % 4)
    body = struct.pack("<I4s", len(text), b"JSON") + text
    return b"glTF" + struct.pack("<II", version, 12 + len(body) + lie_about_length) + body


def good_fit() -> dict:
    return {
        "version": 1, "method": "found", "rotation": [1, 0, 0, 0, 1, 0, 0, 0, 1], "scale": 100.0, "centre": [0.1, 0.2, 0.3],
        "landmarks": [[i * 0.01, 1.0, -2.0] for i in range(scans.LANDMARKS)], "residual_cm": 0.42,
    }


@pytest.fixture
def client(tmp_path, monkeypatch):
    monkeypatch.setattr(config, "SCANS_DIR", tmp_path / "scans")
    return TestClient(create_app())


def kept(tmp_path) -> list[str]:
    root = tmp_path / "scans"
    return sorted(p.relative_to(root).as_posix() for p in root.rglob("*") if p.is_file()) if root.is_dir() else []


# --- receiving a scan ------------------------------------------------------------------------

def test_a_glb_arrives_is_listed_and_comes_back_byte_for_byte(client, tmp_path):
    assert client.get("/api/scans").json() == []
    glb = tiny_glb()
    r = client.post("/api/scans", content=glb)
    assert r.status_code == 200, r.text
    name = r.json()["name"]
    assert scans.NAME_RULE.fullmatch(name)  # the server's own name (the time), nothing from the sender
    assert kept(tmp_path) == [f"{name}/scan.glb"]
    assert client.get("/api/scans").json() == [{"name": name, "size_mb": 0.0, "matched": False}]
    back = client.get(f"/api/scans/{name}/scan.glb")
    assert back.status_code == 200 and back.content == glb
    assert back.headers["content-type"] == "model/gltf-binary"
    # A second one in the same second gets a name of its own.
    other = client.post("/api/scans", content=glb).json()["name"]
    assert other != name and len(client.get("/api/scans").json()) == 2


@pytest.mark.parametrize("body, said", [
    (b"this is not a scan at all", "not a GLB file"),
    (b"PK\x03\x04" + b"\0" * 40, "not a GLB file"),  # a zip (an OBJ export)
    (b"glTF", "not a GLB file"),  # cut off inside the header
    (tiny_glb(version=1), "version 1"),
    (tiny_glb(lie_about_length=100), "cut off"),  # says it is longer than what arrived
    (tiny_glb() + b"extra", "cut off"),
])
def test_what_is_not_a_whole_glb_is_refused_and_nothing_is_kept(client, tmp_path, body, said):
    r = client.post("/api/scans", content=body)
    assert r.status_code == 400 and said in r.json()["error"]
    assert kept(tmp_path) == []  # not even a part of it
    assert client.get("/api/scans").json() == []


def test_too_large_is_stopped_while_it_arrives(client, tmp_path, monkeypatch):
    monkeypatch.setattr(scans, "MAX_SCAN_BYTES", 30)
    r = client.post("/api/scans", content=tiny_glb())
    assert r.status_code == 413 and "too large" in r.json()["error"]
    assert kept(tmp_path) == []


def test_only_so_many_scans_are_kept(client, monkeypatch):
    monkeypatch.setattr(scans, "MAX_SCANS", 1)
    assert client.post("/api/scans", content=tiny_glb()).status_code == 200
    r = client.post("/api/scans", content=tiny_glb())
    assert r.status_code == 409 and "delete a folder" in r.json()["error"]


def test_names_cannot_point_outside_the_scans_folder(client, tmp_path):
    (tmp_path / "secret").mkdir()
    (tmp_path / "secret" / "scan.glb").write_bytes(b"x")
    for name in ("..%2Fsecret", "%2E%2E", "secret", "2026-01-02_10-00-00x", ".incoming"):
        assert client.get(f"/api/scans/{name}/scan.glb").status_code == 404, name
        assert client.get(f"/api/scans/{name}/fit").status_code == 404, name
        assert client.put(f"/api/scans/{name}/fit", json=good_fit()).status_code in (404, 405), name  # refused either way
    assert scans.scan_dir("../secret") is None and scans.scan_dir("2026-01-02_10-00-00") is None  # no such scan


def test_what_a_broken_upload_left_behind_is_cleared_when_the_server_starts(tmp_path, monkeypatch):
    monkeypatch.setattr(config, "SCANS_DIR", tmp_path / "scans")
    part = tmp_path / "scans" / ".incoming" / "abc.part"
    part.parent.mkdir(parents=True)
    part.write_bytes(b"half a scan")
    create_app()
    assert not part.exists()


# --- the match to the face ("fit") ------------------------------------------------------------

def test_a_fit_is_saved_and_read_back_and_marks_the_scan_as_matched(client):
    name = client.post("/api/scans", content=tiny_glb()).json()["name"]
    assert client.get(f"/api/scans/{name}/fit").status_code == 404  # not matched yet
    r = client.put(f"/api/scans/{name}/fit", json={**good_fit(), "smuggled": "x" * 50})
    assert r.status_code == 200, r.text
    fit = client.get(f"/api/scans/{name}/fit").json()
    assert fit["landmarks"] == good_fit()["landmarks"] and fit["scale"] == 100.0 and fit["method"] == "found"
    assert fit["residual_cm"] == 0.42 and re.fullmatch(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}", fit["saved_at"])
    assert "smuggled" not in fit  # only the fields we know reach the file
    assert client.get("/api/scans").json()[0]["matched"] is True


@pytest.mark.parametrize("change, said", [
    ({"version": 2}, "version 1"),
    ({"method": "guessed"}, "method"),
    ({"rotation": [1, 0, 0]}, "rotation"),
    ({"rotation": [1, 0, 0, 0, 1, 0, 0, 0, "1"]}, "rotation"),
    ({"scale": 0}, "scale"),
    ({"scale": True}, "scale"),
    ({"landmarks": [[0, 0, 0]] * 467}, "landmarks"),
    ({"landmarks": [[0, 0]] * 468}, "landmarks"),
])
def test_a_fit_that_is_not_one_is_refused(client, change, said):
    name = client.post("/api/scans", content=tiny_glb()).json()["name"]
    r = client.put(f"/api/scans/{name}/fit", json={**good_fit(), **change})
    assert r.status_code == 400 and said in r.json()["error"]
    assert client.get(f"/api/scans/{name}/fit").status_code == 404


def test_not_a_number_never_reaches_a_fit_file(client):
    name = client.post("/api/scans", content=tiny_glb()).json()["name"]
    text = json.dumps(good_fit()).replace("100.0", "NaN")
    assert client.put(f"/api/scans/{name}/fit", content=text).status_code == 400
    assert client.put(f"/api/scans/{name}/fit", content=b"{not json").status_code == 400


# --- privacy: a scan is a picture of a face --------------------------------------------------

def test_scans_are_never_committed():
    assert config.SCANS_DIR == REPO / "scans" or "PULSESCAPE_SCANS_DIR" in __import__("os").environ
    assert re.search(r"^scans/$", (REPO / ".gitignore").read_text(encoding="utf-8"), re.M)
    if shutil.which("git"):
        out = subprocess.run(["git", "check-ignore", "scans/2026-01-02_10-00-00/scan.glb"], cwd=REPO, capture_output=True, text=True)
        assert out.returncode == 0, "git would not ignore a scan"


def test_the_scans_command_lists_them(client, capsys):
    scans.print_scans()
    assert "No scans" in capsys.readouterr().out
    name = client.post("/api/scans", content=tiny_glb()).json()["name"]
    scans.print_scans()
    out = capsys.readouterr().out
    assert name in out and "not yet" in out and "never committed" in out


# --- the pages ---------------------------------------------------------------------------------

def test_the_upload_page_and_the_viewer_modules_are_served(client):
    page = client.get("/scan/")
    assert page.status_code == 200 and "Wi-Fi" in page.text and "goes nowhere else" in page.text
    for path in ("/scan/scan.js", "/viewer/scanface.js", "/viewer/scanfit.js", "/viewer/scanpanel.js"):
        r = client.get(path)
        assert r.status_code == 200 and r.headers["content-type"].startswith("text/javascript"), path


def test_the_upload_page_is_no_part_of_the_capture_page():
    # The capture page keeps a copy of itself on the phone (sw.js); the upload page needs the PC anyway.
    assert not (REPO / "web" / "phone" / "scan.js").exists()
    assert "/scan/" not in (REPO / "web" / "phone" / "sw.js").read_text(encoding="utf-8")


def test_the_viewer_has_the_shape_choice_the_view_and_honest_wording():
    html = (REPO / "web" / "viewer" / "index.html").read_text(encoding="utf-8")
    assert 'id="shapesel"' in html and 'id="scanfile"' in html and 'data-view="flush"' in html
    assert 'data-period="0"' in html  # real speed
    imports = json.loads(re.search(r'<script type="importmap">(.*?)</script>', html, re.S).group(1))["imports"]
    assert imports["three/addons/"] == "/vendor/three/addons/"
    assert "not less than any norm" in html and "average heartbeat" in html and "kept on this PC only" in html
    panel = (REPO / "web" / "viewer" / "pulsemap.js").read_text(encoding="utf-8")
    assert "not with any outside norm" in panel and "Exaggerated" in panel and "not each beat as it happens" in panel
    face = (REPO / "web" / "viewer" / "face3d.js").read_text(encoding="utf-8")
    assert "Estimated pulse on the face, exaggerated" in face
    for text in (html, panel, face):
        assert not re.search(r"poor circulation|diagnos(?!is\b)|unhealthy|abnormal", text, re.I)


def test_the_files_that_read_glb_are_vendored_and_need_nothing_else():
    wanted = {"addons/loaders/GLTFLoader.js", "addons/utils/BufferGeometryUtils.js", "addons/utils/SkeletonUtils.js"}
    assert wanted <= set(vendor.THREE_FILES.values())
    loader = vendor.THREE_DIR / "addons" / "loaders" / "GLTFLoader.js"
    if not loader.is_file():
        pytest.skip("three.js not vendored on this machine (run: python -m pulsescape vendor)")
    for dest in sorted(wanted):
        text = (vendor.THREE_DIR / dest).read_text(encoding="utf-8")
        imports = set(re.findall(r"""(?:^|\n)\s*(?:import|export)\b[^;'"]*?from\s*['"]([^'"]+)['"]""", text))
        for target in imports - {"three"}:  # "three" comes from the page's import map
            assert target.startswith("../") and ((vendor.THREE_DIR / dest).parent / target).resolve().is_file(), (dest, target)


# --- the JavaScript ----------------------------------------------------------------------------

@needs_node
@pytest.mark.parametrize("path", SCAN_JS)
def test_javascript_parses(path):
    out = subprocess.run(["node", "--check", str(REPO / path)], capture_output=True, text=True)
    assert out.returncode == 0, out.stderr


@needs_node
def test_scan_maths_in_node():
    out = subprocess.run(["node", str(REPO / "tests" / "js_scanface.mjs")], capture_output=True, text=True, timeout=120)
    assert out.returncode == 0, out.stdout[-2000:] + out.stderr[-2000:]
    assert re.search(r"\d+ checks passed", out.stdout)
