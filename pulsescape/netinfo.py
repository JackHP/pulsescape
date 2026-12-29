"""Find the PC's address on the home network (the one the iPhone can reach)."""

import ipaddress
import socket

# Tailscale and some ISPs use this "shared address space"; the iPhone can't
# reach the PC there over plain Wi-Fi.
_CGNAT = ipaddress.ip_network("100.64.0.0/10")


def is_lan_address(ip: str) -> bool:
    """True for a private IPv4 address a phone on the same Wi-Fi could use."""
    try:
        addr = ipaddress.ip_address(ip)
    except ValueError:
        return False
    return (
        addr.version == 4
        and addr.is_private
        and not addr.is_loopback
        and not addr.is_link_local
        and addr not in _CGNAT
    )


def primary_lan_ip() -> str | None:
    """The IPv4 address this PC uses on its default route (normally Wi-Fi).

    "Connecting" a UDP socket to a public address sends no packets; it only
    asks Windows which local address it would use. That skips virtual adapters
    (WSL, Tailscale) that aren't on the default route.
    """
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.connect(("8.8.8.8", 80))
        ip = s.getsockname()[0]
    except OSError:
        return None
    finally:
        s.close()
    return ip if is_lan_address(ip) else None
