"""Local HTTPS certificate so Safari allows camera access on the LAN.

Safari only lets a web page use the camera over HTTPS. A web page on
192.168.x.x can't get a normal public certificate, so we use mkcert:

1. mkcert creates a private "certificate authority" (CA) on this PC. Think of
   it as a stamp only this PC has.
2. It stamps a certificate for the PC's Wi-Fi IP (plus localhost).
3. The iPhone is told to trust that CA (one-time, via `--serve-ca`), so it
   accepts the stamped certificate and shows a padlock.

The CA's *private key* (rootCA-key.pem) never leaves this PC. This module only
ever reads or serves the CA's public certificate (rootCA.pem).
"""

from __future__ import annotations

import datetime as dt
import glob
import hashlib
import json
import os
import plistlib
import shutil
import ssl
import subprocess
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from . import config
from .netinfo import primary_lan_ip

CA_DOWNLOAD_PATH = "/pulsescape-ca.crt"
PROFILE_DOWNLOAD_PATH = "/pulsescape-ca.mobileconfig"


# ---------------------------------------------------------------------------
# Finding and running mkcert
# ---------------------------------------------------------------------------

def find_mkcert() -> Path | None:
    """Locate mkcert.exe even if this shell started before winget updated PATH."""
    found = shutil.which("mkcert")
    if found:
        return Path(found)
    local = os.environ.get("LOCALAPPDATA", "")
    candidates = [Path(local, "Microsoft", "WinGet", "Links", "mkcert.exe")]
    candidates += [
        Path(p)
        for p in glob.glob(
            os.path.join(local, "Microsoft", "WinGet", "Packages", "FiloSottile.mkcert*", "*.exe")
        )
    ]
    for c in candidates:
        if c.is_file():
            return c
    return None


def _mkcert() -> Path:
    exe = find_mkcert()
    if exe is None:
        raise SystemExit(
            "mkcert is not installed. Install it with:\n"
            "    winget install FiloSottile.mkcert\n"
            "then run this command again."
        )
    return exe


def ca_root() -> Path:
    """Folder where mkcert keeps its CA (rootCA.pem and the private rootCA-key.pem)."""
    out = subprocess.run([str(_mkcert()), "-CAROOT"], capture_output=True, text=True, check=True)
    return Path(out.stdout.strip())


# ---------------------------------------------------------------------------
# Making the certificate
# ---------------------------------------------------------------------------

def make_certificate(ip: str | None = None) -> dict:
    """Create/trust the local CA on this PC and issue a certificate for `ip`."""
    exe = _mkcert()
    ip = ip or primary_lan_ip()
    if ip is None:
        raise SystemExit(
            "Couldn't detect this PC's Wi-Fi address. Find it with `ipconfig` "
            "(Wireless LAN adapter Wi-Fi -> IPv4 Address) and pass it: --ip 192.168.x.x"
        )

    print("Step 1/2: making sure the local CA exists and Windows trusts it.")
    print("  If Windows shows a security warning about installing a certificate")
    print("  from 'mkcert', click Yes. (Nothing appears if it's already trusted.)")
    # TRUST_STORES=system: only the Windows store. Without it mkcert also tries
    # Java's store when Java is installed, which needs admin rights and fails.
    env = {**os.environ, "TRUST_STORES": "system"}
    subprocess.run([str(exe), "-install"], check=True, env=env)

    print(f"\nStep 2/2: issuing a certificate for {ip}, localhost, 127.0.0.1")
    config.CERT_DIR.mkdir(exist_ok=True)
    hosts = [ip, "localhost", "127.0.0.1", "::1"]
    subprocess.run(
        [
            str(exe),
            "-cert-file", str(config.CERT_FILE),
            "-key-file", str(config.KEY_FILE),
            *hosts,
        ],
        check=True,
        env=env,
    )

    info = {
        "ips": [ip],
        "hosts": hosts,
        "created": dt.datetime.now().isoformat(timespec="seconds"),
        "ca_root": str(ca_root()),
    }
    config.CERT_INFO_FILE.write_text(json.dumps(info, indent=2), encoding="utf-8")
    return info


def load_cert_info() -> dict | None:
    try:
        return json.loads(config.CERT_INFO_FILE.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None


def certificate_problem(cert_exists: bool, info: dict | None, current_ip: str | None) -> str | None:
    """Return a human-readable reason the server can't serve HTTPS, or None if OK."""
    fix = r"Run:  .venv\Scripts\python.exe -m pulsescape cert"
    if not cert_exists:
        return "There is no HTTPS certificate yet.\n" + fix
    if info is None:
        return "certs/cert_info.json is missing or unreadable, so the certificate's IP is unknown.\n" + fix
    if current_ip is not None and current_ip not in info.get("ips", []):
        return (
            f"This PC's Wi-Fi address is now {current_ip}, but the certificate was made "
            f"for {', '.join(info.get('ips', []))}, so the iPhone would get a warning.\n"
            + fix
            + "\nThe iPhone doesn't need re-trusting: the CA stays the same.\n"
            "Tip: a DHCP reservation in your router keeps the PC's address fixed."
        )
    return None


def check_certificate() -> dict:
    """Refuse to start the server with a missing or stale certificate."""
    info = load_cert_info()
    problem = certificate_problem(
        config.CERT_FILE.is_file() and config.KEY_FILE.is_file(), info, primary_lan_ip()
    )
    if problem:
        raise SystemExit(problem)
    return info


# ---------------------------------------------------------------------------
# Handing the CA certificate to the iPhone (temporary plain-HTTP server)
# ---------------------------------------------------------------------------

_INSTRUCTIONS = """<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Pulsescape certificate</title>
<style>
 body {{ font: 17px/1.5 -apple-system, system-ui, sans-serif; margin: 0; padding: 20px 16px;
        background: #0b0f14; color: #e6edf3; }}
 a.button {{ display: block; text-align: center; background: #2f81f7; color: #fff;
            padding: 14px; border-radius: 10px; text-decoration: none; font-weight: 600; }}
 ol li {{ margin-bottom: 10px; }}
 code {{ background: #1f2630; padding: 1px 5px; border-radius: 4px; }}
</style></head><body>
<h1>Trust the Pulsescape certificate</h1>
<p><a class="button" href="{profile}">1. Download profile</a></p>
<ol>
 <li>Safari either asks to allow a configuration profile (tap <b>Allow</b>, then
     <b>Close</b>) or just shows a download icon. If it's the icon, tap it (or open
     the <b>Files</b> app &rarr; Downloads) and tap <b>pulsescape-ca.mobileconfig</b>.</li>
 <li>Open <b>Settings</b>. <b>Profile Downloaded</b> appears just under your name at
     the top. If it isn't there: <b>General &rarr; VPN &amp; Device Management</b>,
     under <i>Downloaded Profile</i>. Tap it, then <b>Install</b> (top right) and
     enter your passcode. It shows as "Not Verified"; that's expected for a
     home-made certificate. Install within 8 minutes or iOS discards it.</li>
 <li>Go to <b>Settings &rarr; General &rarr; About &rarr; Certificate Trust Settings</b>
     (at the very bottom of About) and turn on the <b>mkcert</b> root certificate.
     Safari ignores the certificate until you do this step.</li>
 <li>Start the server on the PC, then open <code>https://{ip}:{https_port}/</code> in Safari. You should see no warning.</li>
</ol>
<p>To remove it later: Settings &rarr; General &rarr; VPN &amp; Device Management.</p>
<p style="font-size:14px;color:#8b949e">If the profile won't download, try the
<a style="color:#58a6ff" href="{cert}">plain certificate file</a> instead.</p>
</body></html>
"""


def make_mobileconfig(ca_pem: bytes) -> bytes:
    """Wrap the CA's public certificate in an iOS configuration profile.

    iOS sometimes just saves a bare certificate file without offering to
    install it. A .mobileconfig is iOS's own install format, so Safari always
    hands it to Settings. The profile contains one item: the CA certificate.
    """
    der = ssl.PEM_cert_to_DER_cert(ca_pem.decode("ascii"))
    fingerprint = hashlib.sha256(der).hexdigest()
    # IDs derived from the certificate: downloading twice gives the same
    # profile rather than a duplicate.
    cert_uuid = str(uuid.uuid5(uuid.NAMESPACE_URL, f"pulsescape-ca-cert-{fingerprint}")).upper()
    profile_uuid = str(uuid.uuid5(uuid.NAMESPACE_URL, f"pulsescape-ca-profile-{fingerprint}")).upper()
    profile = {
        "PayloadContent": [
            {
                "PayloadType": "com.apple.security.root",
                "PayloadVersion": 1,
                "PayloadIdentifier": "local.pulsescape.ca.cert",
                "PayloadUUID": cert_uuid,
                "PayloadDisplayName": "mkcert local CA (Pulsescape)",
                "PayloadCertificateFileName": "pulsescape-ca.cer",
                "PayloadContent": der,
            }
        ],
        "PayloadType": "Configuration",
        "PayloadVersion": 1,
        "PayloadIdentifier": "local.pulsescape.ca",
        "PayloadUUID": profile_uuid,
        "PayloadDisplayName": "Pulsescape local HTTPS",
        "PayloadDescription": (
            "Lets Safari trust the Pulsescape server running on your PC. "
            "Remove any time in Settings > General > VPN & Device Management."
        ),
        "PayloadRemovalDisallowed": False,
    }
    return plistlib.dumps(profile)


def make_ca_handler(ca_pem: bytes, ip: str, https_port: int):
    """Build a request handler that serves the instructions page and the CA's public certificate only."""
    page = _INSTRUCTIONS.format(
        profile=PROFILE_DOWNLOAD_PATH, cert=CA_DOWNLOAD_PATH, ip=ip, https_port=https_port
    ).encode()
    profile = make_mobileconfig(ca_pem)

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):  # noqa: N802 (name required by http.server)
            if self.path == "/":
                self._send(200, "text/html; charset=utf-8", page)
            elif self.path == PROFILE_DOWNLOAD_PATH:
                # iOS's MIME type for configuration profiles.
                self._send(200, "application/x-apple-aspen-config", profile)
            elif self.path == CA_DOWNLOAD_PATH:
                self._send(200, "application/x-x509-ca-cert", ca_pem)
            else:
                self._send(404, "text/plain", b"Not found")

        def _send(self, status: int, ctype: str, body: bytes):
            self.send_response(status)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, fmt, *args):
            print(f"  [ca] {self.address_string()} {fmt % args}")

    return Handler


def serve_ca(port: int = config.CA_PORT) -> None:
    """Serve the CA's public certificate over plain HTTP until Ctrl+C."""
    info = check_certificate()
    ca_file = Path(info["ca_root"]) / "rootCA.pem"  # public part only, never rootCA-key.pem
    ca_pem = ca_file.read_bytes()
    ip = info["ips"][0]
    server = ThreadingHTTPServer(("0.0.0.0", port), make_ca_handler(ca_pem, ip, config.HTTPS_PORT))
    print(f"\nOn the iPhone, open this in Safari:  http://{ip}:{port}/")
    print("and follow the steps on that page. Press Ctrl+C here when you're done.\n")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
        print("CA server stopped.")
