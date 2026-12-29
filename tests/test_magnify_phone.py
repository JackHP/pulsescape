"""The phone's live blood signal per skin area (web/phone/magnify.js), checked in node."""

import json
import re
import shutil
import subprocess
from pathlib import Path

import numpy as np
import pytest
from scipy.signal import butter

REPO = Path(__file__).resolve().parents[1]
needs_node = pytest.mark.skipif(shutil.which("node") is None, reason="node not installed")


def test_the_phone_filter_is_the_servers_kind_of_filter():
    """The coefficients typed into magnify.js are exactly scipy's Butterworth band-pass."""
    text = (REPO / "web" / "phone" / "magnify.js").read_text(encoding="utf-8")
    block = text[text.index("export const SOS"):text.index("];", text.index("export const SOS"))]
    rows = [[float(v) for v in re.findall(r"-?\d+\.?\d*(?:e-?\d+)?", line)] for line in block.splitlines()[1:]]
    js = np.array([r for r in rows if r])
    np.testing.assert_allclose(js, butter(2, [0.7, 3.0], btype="bandpass", fs=30.0, output="sos"), rtol=1e-9)


@needs_node
def test_live_magnifier_in_node():
    out = subprocess.run(["node", str(REPO / "tests" / "js_magnify.mjs")], capture_output=True, text=True,
                         cwd=REPO, timeout=60)
    assert out.returncode == 0, out.stderr
    r = json.loads(out.stdout)
    pulse = r["pulse"]
    assert pulse["nullsAtStart"] == 60  # 2 s of settling before anything is shown
    # (r+b)/2 - g of a 0.3% blood pulse = 0.3% x (0.77 - 0.43) / 0.543 = 0.19%; the filter passes ~all of it.
    assert pulse["amp"] == pytest.approx(0.003 * (0.77 - 0.43) / 0.5433, rel=0.15)
    assert pulse["corr"] > 0.98 and abs(pulse["lagMs"]) <= 200  # in step, within a fifth of a second
    assert r["noPulseWithBob"]["amp"] < 0.05 * pulse["amp"]  # a brightness bob cancels out
    assert r["pulseWithBob"]["amp"] == pytest.approx(pulse["amp"], rel=0.05)
    assert r["afterLossIsNull"]  # face gone 0.5 s+: settles again before showing anything
