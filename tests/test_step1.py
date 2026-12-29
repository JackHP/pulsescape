"""Step 0/1 checks: CLI, static pages, certificate guard, CA hand-off server."""

import plistlib
import ssl
import threading
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer

import pytest
from fastapi.testclient import TestClient

from pulsescape.__main__ import main
from pulsescape.app import create_app
from pulsescape.certs import (
    CA_DOWNLOAD_PATH,
    PROFILE_DOWNLOAD_PATH,
    certificate_problem,
    make_ca_handler,
)
from pulsescape.netinfo import is_lan_address


def test_cli_help_exits_cleanly():
    with pytest.raises(SystemExit) as exc:
        main(["--help"])
    assert exc.value.code == 0


def test_phone_page_is_served_without_caching():
    client = TestClient(create_app())
    r = client.get("/phone/")
    assert r.status_code == 200
    assert "Pulsescape phone" in r.text
    assert r.headers["cache-control"] == "no-store"
    assert client.get("/phone/main.js").status_code == 200


def test_serve_refuses_a_port_already_in_use():
    import socket

    from pulsescape.app import check_port_free

    with socket.socket() as busy:
        busy.bind(("127.0.0.1", 0))
        busy.listen()
        port = busy.getsockname()[1]
        with pytest.raises(SystemExit, match="already in use"):
            check_port_free(port)
    check_port_free(port)  # closed again: no error


@pytest.mark.parametrize(
    "ip,expected",
    [
        ("192.168.0.10", True),
        ("10.0.0.5", True),
        ("100.64.0.1", False),  # Tailscale / carrier NAT
        ("127.0.0.1", False),
        ("169.254.3.4", False),  # link-local (no DHCP)
        ("8.8.8.8", False),
        ("not-an-ip", False),
    ],
)
def test_is_lan_address(ip, expected):
    assert is_lan_address(ip) is expected


def test_certificate_guard():
    info = {"ips": ["192.168.0.10"]}
    assert certificate_problem(True, info, "192.168.0.10") is None
    assert certificate_problem(True, info, None) is None  # offline: localhost still works
    assert "no HTTPS certificate" in certificate_problem(False, None, "192.168.0.10")
    stale = certificate_problem(True, info, "192.168.0.11")
    assert "192.168.0.11" in stale and "doesn't need re-trusting" in stale


def test_ca_server_serves_only_the_public_certificate():
    fake_der = b"\x30\x03not-a-real-certificate"
    fake_pem = ssl.DER_cert_to_PEM_cert(fake_der).encode()
    server = ThreadingHTTPServer(("127.0.0.1", 0), make_ca_handler(fake_pem, "192.168.0.10", 8443))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{server.server_address[1]}"
    try:
        with urllib.request.urlopen(base + CA_DOWNLOAD_PATH) as r:
            assert r.read() == fake_pem
            assert r.headers["Content-Type"] == "application/x-x509-ca-cert"
        # The iOS profile wraps exactly that certificate as a root-CA payload.
        with urllib.request.urlopen(base + PROFILE_DOWNLOAD_PATH) as r:
            assert r.headers["Content-Type"] == "application/x-apple-aspen-config"
            profile = plistlib.loads(r.read())
        (payload,) = profile["PayloadContent"]
        assert payload["PayloadType"] == "com.apple.security.root"
        assert payload["PayloadContent"] == fake_der
        assert profile["PayloadType"] == "Configuration"
        with urllib.request.urlopen(base + "/") as r:
            assert "Certificate Trust Settings" in r.read().decode()
        for path in ("/rootCA-key.pem", "/../rootCA-key.pem", "/key.pem"):
            with pytest.raises(urllib.error.HTTPError) as exc:
                urllib.request.urlopen(base + path)
            assert exc.value.code == 404
    finally:
        server.shutdown()
        server.server_close()
