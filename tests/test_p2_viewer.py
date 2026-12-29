"""Phase 2 steps 4-5: the viewer's 3D pulse map, its demo fixture and three.js vendoring."""

from __future__ import annotations

import importlib.util
import io
import json
import math
import re
import shutil
import subprocess
import tarfile
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from pulsescape import vendor
from pulsescape.app import create_app
from pulsescape.regions import load_regions

REPO = Path(__file__).resolve().parents[1]
VIEWER = REPO / "web" / "viewer"
FIXTURE = VIEWER / "fixtures" / "map-demo.json"
VIEWER_JS = ["viewer.js", "pulsemap.js", "face3d.js", "quality.js"]

needs_node = pytest.mark.skipif(shutil.which("node") is None, reason="node not installed")


def load_fixture() -> dict:
    def no_nan(name):
        raise AssertionError(f"{name} in the fixture (must be JSON-safe: null, not NaN)")

    return json.loads(FIXTURE.read_text(encoding="utf-8"), parse_constant=no_nan)


# --- served to the browser -------------------------------------------------------------------

def test_viewer_page_and_modules_are_served_as_javascript():
    client = TestClient(create_app())
    page = client.get("/viewer/")
    assert page.status_code == 200 and page.headers["content-type"].startswith("text/html")
    for name in VIEWER_JS:
        r = client.get(f"/viewer/{name}")
        assert r.status_code == 200, name
        assert r.headers["content-type"].startswith("text/javascript"), name
    r = client.get("/viewer/fixtures/map-demo.json")
    assert r.status_code == 200 and r.headers["content-type"].startswith("application/json")


def test_page_has_the_map_panel_honest_wording_and_import_map():
    html = (VIEWER / "index.html").read_text(encoding="utf-8")
    assert 'id="pulsemap"' in html and 'id="face3d"' in html
    for view in ("strength", "timing", "confidence", "symmetry", "change", "animation"):
        assert f'data-view="{view}"' in html
    assert "estimated" in html and "experimental" in html and "not a diagnosis" in html
    assert "as in a mirror" in html
    imports = json.loads(re.search(r'<script type="importmap">(.*?)</script>', html, re.S).group(1))["imports"]
    # The bare "three" specifier points at the file `pulsescape vendor` installs.
    assert imports["three"] == "/vendor/three/" + vendor.THREE_FILES["package/build/three.module.js"]
    # The import map must come before any module script.
    assert html.index('type="importmap"') < html.index('type="module"')


def test_viewer_speaks_the_contract_messages():
    viewer = (VIEWER / "viewer.js").read_text(encoding="utf-8")
    panel = (VIEWER / "pulsemap.js").read_text(encoding="utf-8")
    assert 'msg.type === "map"' in viewer and 'msg.type === "baselines"' in viewer
    # A map from a previous source is ignored, like results.
    assert re.search(r'msg\.type === "map"\)\s*\{\s*if \(msg\.recording && status\.recording && msg\.recording !== status\.recording\) return',
                     viewer)
    assert "pulseMap.clear()" in viewer and "pulseMap.markStale(" in viewer and "pulseMap.watchdog(" in viewer
    assert 'type: "save_baseline", name' in panel and 'type: "use_baseline", name' in panel


# --- the demo fixture is shaped like the live message ------------------------------------------

REGION_KEYS = {"id", "strength", "strength_err", "delay_ms", "delay_err_ms", "correlation",
               "confidence", "reasons", "pixels", "beat"}


def test_fixture_is_contract_shaped():
    m = load_fixture()
    for key in ("type", "recording", "phone", "status", "seconds", "needed", "window_s", "bpm",
                "reference_snr_db", "beat_samples", "regions", "symmetry", "landmarks", "baseline"):
        assert key in m, key
    assert m["type"] == "map" and m["status"] == "ok" and m["phone"] in ("connected", "replaying")
    regions = load_regions()
    assert [r["id"] for r in m["regions"]] == [r.id for r in regions]  # THE region order
    n = m["beat_samples"]
    for r in m["regions"]:
        assert set(r) == REGION_KEYS, r["id"]
        assert isinstance(r["reasons"], list)
        assert 0 <= r["confidence"] <= 1
        if r["confidence"] < 0.5:
            assert r["beat"] is None and r["reasons"], r["id"]  # not confident: no beat, and a reason
        else:
            assert len(r["beat"]) == n and all(math.isfinite(b) for b in r["beat"])
    assert 0 < sum(r["confidence"] < 0.5 for r in m["regions"]) < 10  # a few greyed-out regions
    pairs = m["symmetry"]["pairs"]
    assert [(p["right"], p["left"]) for p in pairs] == [(r.id, r.mirror) for r in regions if r.side == "right"]
    for key in ("index", "index_err", "significant"):
        assert key in m["symmetry"]
    assert len(m["landmarks"]) == 478 and all(len(p) == 3 for p in m["landmarks"])
    assert all(0 < x < 1 and 0 < y < 1 for x, y, _ in m["landmarks"])
    compare = m["baseline"]["compare"]
    assert m["baseline"]["name"] and isinstance(compare["summary"], str)
    assert [c["id"] for c in compare["regions"]] == [r.id for r in regions]
    for c in compare["regions"]:
        assert set(c) == {"id", "change", "change_err", "significant"}


def test_fixture_carries_the_known_pattern():
    """Left side 0.8x the right (asymmetry=0.8) and later towards the top of the face."""
    m = load_fixture()
    ratios = sorted(p["ratio"] for p in m["symmetry"]["pairs"] if p["ratio"] is not None)
    assert ratios[len(ratios) // 2] == pytest.approx(0.8, abs=0.04)
    assert m["symmetry"]["significant"]
    assert m["symmetry"]["index"] < 0  # (left - right) / (left + right), as signal/symmetry.py
    centre_y = {r.id: r.centre[1] for r in load_regions()}
    ok = [r for r in m["regions"] if r["confidence"] >= 0.5]
    top = max(ok, key=lambda r: centre_y[r["id"]])
    bottom = min(ok, key=lambda r: centre_y[r["id"]])
    assert top["delay_ms"] > bottom["delay_ms"]


def test_fixture_is_up_to_date_with_its_generator(tmp_path, monkeypatch):
    spec = importlib.util.spec_from_file_location("make_map_fixture", REPO / "tests" / "make_map_fixture.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    out = tmp_path / "map-demo.json"
    monkeypatch.setattr(module, "OUT", out)
    monkeypatch.setattr(module, "REPO", tmp_path)  # only used for the printed path
    module.main()
    assert out.read_bytes() == FIXTURE.read_bytes(), "run: .venv\\Scripts\\python.exe tests\\make_map_fixture.py"


# --- three.js is pinned and checked like MediaPipe ---------------------------------------------

def test_vendor_pins_include_three():
    assert vendor.PINS["three"] == vendor.THREE_VERSION
    assert re.fullmatch(r"0\.\d+\.\d+", vendor.THREE_VERSION)
    assert re.fullmatch(r"sha512-[A-Za-z0-9+/]{86}==", vendor.PINS["three-integrity"])
    assert vendor.THREE_URL.endswith(f"three-{vendor.THREE_VERSION}.tgz")
    assert set(vendor.THREE_FILES.values()) >= {"three.module.js", "three.core.js"}
    # MediaPipe's own pins are unchanged, so existing installs stay valid.
    assert vendor.MEDIAPIPE_PINS == {
        "tasks-vision": vendor.TASKS_VISION_VERSION,
        "tasks-vision-integrity": vendor.TASKS_VISION_INTEGRITY,
        "face-model-sha256": vendor.FACE_MODEL_SHA256,
    }


@pytest.fixture
def vendor_dirs(tmp_path, monkeypatch):
    mp, three = tmp_path / "mediapipe", tmp_path / "three"
    monkeypatch.setattr(vendor, "VENDOR_DIR", tmp_path)
    monkeypatch.setattr(vendor, "MEDIAPIPE_DIR", mp)
    monkeypatch.setattr(vendor, "VERSIONS_FILE", mp / "versions.json")
    monkeypatch.setattr(vendor, "THREE_DIR", three)
    monkeypatch.setattr(vendor, "THREE_VERSIONS_FILE", three / "versions.json")
    # The typeface is checked too (vendor.FONTS_*); these tests are about the two libraries, so it is "there".
    fonts = tmp_path / "fonts"
    monkeypatch.setattr(vendor, "FONTS_DIR", fonts)
    monkeypatch.setattr(vendor, "FONTS_VERSIONS_FILE", fonts / "versions.json")
    _install(fonts, vendor.ARCHIVO_FILES.values(), vendor.FONTS_PINS)
    return mp, three


def _install(directory: Path, files, pins: dict) -> None:
    for dest in files:
        (directory / dest).parent.mkdir(parents=True, exist_ok=True)
        (directory / dest).write_bytes(b"x")
    (directory / "versions.json").write_text(json.dumps(pins), encoding="utf-8")


def test_vendor_problem_reports_missing_or_old_three(vendor_dirs):
    mp, three = vendor_dirs
    problem = vendor.vendor_problem()
    assert "MediaPipe" in problem and "three.js" in problem and "pulsescape vendor" in problem
    assert "Archivo" not in problem

    _install(mp, [*vendor.TASKS_VISION_FILES.values(), "face_landmarker.task"], vendor.MEDIAPIPE_PINS)
    problem = vendor.vendor_problem()
    assert "three.js" in problem and "MediaPipe" not in problem

    _install(three, vendor.THREE_FILES.values(), {**vendor.THREE_PINS, "three": "0.100.0"})  # an old version
    assert "three.js" in vendor.vendor_problem()

    _install(three, vendor.THREE_FILES.values(), vendor.THREE_PINS)
    assert vendor.vendor_problem() is None

    (three / "three.core.js").unlink()  # three.module.js can't load without it
    assert "three.js" in vendor.vendor_problem()


def _fake_three_tgz() -> bytes:
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz") as tar:
        for name in vendor.THREE_FILES:
            data = f"// {name}\n".encode()
            info = tarfile.TarInfo(name)
            info.size = len(data)
            tar.addfile(info, io.BytesIO(data))
    return buf.getvalue()


def test_three_download_is_hash_checked_and_extracted_from_the_table_only(vendor_dirs, monkeypatch):
    mp, three = vendor_dirs
    tgz = _fake_three_tgz()
    monkeypatch.setattr(vendor, "_download", lambda url: tgz)
    with pytest.raises(vendor.IntegrityError):
        vendor._fetch_three()  # the real pin doesn't match these bytes
    assert not three.exists() or not any(three.iterdir())

    monkeypatch.setattr(vendor, "THREE_INTEGRITY", vendor.npm_integrity(tgz))
    monkeypatch.setattr(vendor, "THREE_PINS", {"three": vendor.THREE_VERSION, "three-integrity": vendor.npm_integrity(tgz)})
    vendor._fetch_three()
    # (the files that read .glb scans keep their folders: addons/loaders/..., addons/utils/...)
    installed = sorted(p.relative_to(three).as_posix() for p in three.rglob("*") if p.is_file())
    assert installed == sorted([*vendor.THREE_FILES.values(), "versions.json"])
    assert vendor._three_ok()


def test_vendored_three_needs_nothing_else():
    """If three.js is installed here: three.module.js imports only ./three.core.js, and that imports nothing."""
    module = vendor.THREE_DIR / "three.module.js"
    if not module.is_file():
        pytest.skip("three.js not vendored on this machine (run: python -m pulsescape vendor)")
    imports = set(re.findall(r"""(?:^|\n)\s*(?:import|export)\b[^;'"]*?from\s*['"]([^'"]+)['"]""", module.read_text(encoding="utf-8")))
    assert imports == {"./three.core.js"}
    core = (vendor.THREE_DIR / "three.core.js").read_text(encoding="utf-8")
    assert not re.search(r"""(?:^|\n)\s*import\b[^;]*?from\s*['"]""", core)


# --- the JavaScript ----------------------------------------------------------------------------

@needs_node
@pytest.mark.parametrize("path", [*(f"web/viewer/{n}" for n in VIEWER_JS), "tests/js_face3d.mjs"])
def test_javascript_parses(path):
    out = subprocess.run(["node", "--check", str(REPO / path)], capture_output=True, text=True)
    assert out.returncode == 0, out.stderr


@needs_node
def test_face3d_helpers_in_node():
    """Colour scales, value -> colour per view, beat interpolation, mirroring, shape fitting."""
    out = subprocess.run(["node", str(REPO / "tests" / "js_face3d.mjs")], capture_output=True, text=True,
                         encoding="utf-8", cwd=REPO)
    assert out.returncode == 0, out.stdout + out.stderr
    assert json.loads(out.stdout.strip().splitlines()[-1])["passed"] >= 20
