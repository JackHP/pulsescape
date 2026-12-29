"""Paths and ports in one place, so other modules don't hard-code them."""

import os
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
WEB_DIR = REPO_ROOT / "web"
SHARED_DIR = REPO_ROOT / "shared"
# PULSESCAPE_RECORDINGS_DIR / PULSESCAPE_BASELINES_DIR point these elsewhere: a check that runs the
# simulator against a spare server (experiments/ui_live_check.mjs) then leaves the real folders alone.
RECORDINGS_DIR = Path(os.environ.get("PULSESCAPE_RECORDINGS_DIR") or REPO_ROOT / "recordings")
# Saved pulse maps to compare later sessions against (physiological data: gitignored).
BASELINES_DIR = Path(os.environ.get("PULSESCAPE_BASELINES_DIR") or REPO_ROOT / "baselines")
# 3D scans of your face for the viewer (pulsescape/scans.py): a picture
# of a face, so gitignored like the recordings. PULSESCAPE_SCANS_DIR points
# it elsewhere (experiments/scan_check.mjs uses a throwaway folder).
SCANS_DIR = Path(os.environ.get("PULSESCAPE_SCANS_DIR") or REPO_ROOT / "scans")

CERT_DIR = REPO_ROOT / "certs"
CERT_FILE = CERT_DIR / "cert.pem"
KEY_FILE = CERT_DIR / "key.pem"
CERT_INFO_FILE = CERT_DIR / "cert_info.json"

# HTTPS server: phone page, PC viewer and WebSockets.
HTTPS_PORT = 8443
# Plain HTTP, used only while handing the CA certificate to the iPhone
# (`python -m pulsescape cert --serve-ca`). Not running otherwise.
CA_PORT = 8000
