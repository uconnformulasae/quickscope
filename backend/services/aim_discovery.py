"""Shared AiM UDP discovery (port 36002) used by live streaming and session download."""

from __future__ import annotations

import logging
import re
import socket
import time
from typing import NamedTuple

from services.aim_device_cache import get_cached, pinned_serial, record_from_parsed
from services.settings_store import load as load_settings

logger = logging.getLogger(__name__)

DISCOVERY_PORT = 36002
DISCOVERY_MAGIC = b"aim-ka"
DATA_PORT = 2000
DEFAULT_DEVICE_IP = "10.0.0.1"

_DEFAULT_DEVICE_IPS = (DEFAULT_DEVICE_IP, "192.168.137.1", "192.168.1.1", "192.168.4.1")
_BROADCAST_IP = "255.255.255.255"

# The identity every logger puts in its reply, "AiM-<MODEL>-<SERIAL>-<VEHICLE>"
# (docs/protocol/aim-live-protocol.md §2.2). The vehicle name is optional here
# because only the model and serial appear in every captured reply, and a
# filter that turned a real logger away would leave the app with no device.
# For the same reason the model may hold any character: only one model has
# been captured, and the serial is the first all-digit field after it.
_IDENTITY_RE = re.compile(r"AiM-([^\x00]+?)-(\d+)(?:-([^\x00]*))?(?:\x00|$)")


class _Reply(NamedTuple):
    """A discovery reply that carries a logger identity."""

    ip: str
    data: bytes
    serial: str


def configured_device_ip() -> str:
    return load_settings().get("aim_device_ip", DEFAULT_DEVICE_IP)


def configured_device_port() -> int:
    return int(load_settings().get("aim_device_port", DATA_PORT))


def resolve_device_host(host: str | None = None) -> str:
    """Where to dial the logger: an explicit host, else the address it last
    answered from, else the one in Settings. The one place this is decided."""
    if host:
        return host
    cached = get_cached()
    if cached is not None:
        return cached.ip
    return configured_device_ip() or DEFAULT_DEVICE_IP


def remember_device(ip: str, data: bytes) -> dict:
    """Parse a discovery reply and record the device as reachable.

    Both discovery entry points (the session browser's and the live view's)
    end here, so they can't disagree about who the logger is. A datagram
    without a logger identity is somebody else's traffic on an open UDP port:
    it is parsed for the caller but never recorded as the device.
    """
    info = parse_discovery_text(ip, data)
    if info["serial"]:
        record_from_parsed(info)
    return info


def candidate_device_ips() -> list[str]:
    """Configured IP first, then common AiM hotspot defaults."""
    candidates = [configured_device_ip()]
    for default_ip in _DEFAULT_DEVICE_IPS:
        if default_ip not in candidates:
            candidates.append(default_ip)
    return candidates


def probe_device_ips(timeout: float = 2.0) -> tuple[str, bytes] | None:
    """Probe every candidate IP and the LAN broadcast at once; return (ip, reply) or None.

    The pick is the one probing a single address at a time would make: the
    earliest candidate that answers wins, and a device found only through the
    broadcast ranks last (see ``_choose_device`` for who wins there). The
    broadcast finds a logger whose DHCP address is no candidate, as Race
    Studio's first-time discovery does (docs/protocol/aim-live-protocol.md
    §2.1). All probes share one ``timeout``, so "no device" costs one wait
    rather than one per address.
    """
    candidates = candidate_device_ips()
    addressed: _Reply | None = None
    strangers: list[_Reply] = []
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1)
            addressed, strangers = _probe_all(sock, candidates, timeout)
    except OSError as exc:
        logger.debug("AiM UDP discovery: socket setup failed: %s", exc)
    chosen = _choose_device(addressed, strangers)
    if chosen is None:
        logger.warning("AiM UDP discovery: no usable reply from %s or broadcast", candidates)
        return None
    if chosen is addressed:
        logger.info("AiM UDP discovery: using %s (%d-byte reply)", chosen.ip, len(chosen.data))
    else:
        logger.info("AiM UDP discovery: found device at %s via broadcast (not in candidate list)", chosen.ip)
    return chosen.ip, chosen.data


def _choose_device(addressed: _Reply | None, strangers: list[_Reply]) -> _Reply | None:
    """Which answer to trust, when more than one host claims to be the logger.

    An address we dialled ourselves comes first, because it is the one in
    Settings or an AiM default; that is also how the user reaches a second
    logger. Then the logger this install has connected to, wherever DHCP has
    since put it. Otherwise only an unmistakable answer counts: guessing
    between strangers on the Wi-Fi is how the app ends up streaming somebody
    else's data.
    """
    if addressed is not None:
        return addressed
    pinned = pinned_serial()
    if pinned:
        ours = [reply for reply in strangers if reply.serial == pinned]
        if len(ours) == 1:
            return ours[0]
        if ours:
            logger.warning(
                "AiM UDP discovery: %d addresses answered for serial %s; ignoring all of them",
                len(ours),
                pinned,
            )
        elif strangers:
            logger.warning(
                "AiM UDP discovery: only other loggers answered (serial %s expected);"
                " set the device IP in Settings to use one",
                pinned,
            )
        return None
    if len(strangers) == 1:
        return strangers[0]
    if strangers:
        logger.warning(
            "AiM UDP discovery: %d addresses answered (%s); set the device IP in Settings to pick one",
            len(strangers),
            ", ".join(reply.ip for reply in strangers),
        )
    return None


def _probe_all(
    sock: socket.socket, candidates: list[str], timeout: float
) -> tuple[_Reply | None, list[_Reply]]:
    """Send every probe, then collect replies until ``timeout`` runs out.

    Returns the best-ranked reply from an address we dialled, and one reply
    per other address that answered the broadcast.
    """
    broadcast_rank = len(candidates)
    sent = [rank for rank, ip in enumerate((*candidates, _BROADCAST_IP)) if _send_probe(sock, ip)]
    best: _Reply | None = None
    best_rank = broadcast_rank + 1
    strangers: dict[str, _Reply] = {}
    deadline = time.monotonic() + timeout
    # Probing in order would stop at the first probe that went out if it
    # answered, so its reply ends the wait.
    while sent and best_rank > sent[0]:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            break
        sock.settimeout(remaining)
        try:
            data, (ip, _port) = sock.recvfrom(4096)
        except socket.timeout:
            break
        except OSError as exc:
            # Windows raises an earlier probe's ICMP port-unreachable on the
            # next recvfrom of this shared socket; the other probes are still out.
            logger.debug("AiM UDP: receive error: %s", exc)
            continue
        reply = _logger_reply(ip, data)
        if reply is None:
            continue
        if ip not in candidates:
            strangers.setdefault(ip, reply)  # the first answer from each address
        else:
            rank = candidates.index(ip)
            if rank < best_rank:
                best, best_rank = reply, rank
    return best, list(strangers.values())


def _logger_reply(ip: str, data: bytes) -> _Reply | None:
    """The reply as a logger's answer, or None if it does not look like one.

    Port 36002 is open to the whole network and anyone on it can answer the
    broadcast, so a datagram without an identity is not a device of ours.
    """
    serial = parse_discovery_text(ip, data)["serial"] if data else ""
    if not serial:
        logger.debug("AiM UDP: ignoring %d bytes from %s with no AiM identity", len(data), ip)
        return None
    return _Reply(ip, data, serial)


def _send_probe(sock: socket.socket, ip: str) -> bool:
    try:
        sock.sendto(DISCOVERY_MAGIC, (ip, DISCOVERY_PORT))
    except OSError as exc:
        logger.debug("AiM UDP: probe %s failed: %s", ip, exc)
        return False
    return True


def parse_discovery_text(ip: str, data: bytes) -> dict:
    """Parse a discovery reply into a loose dict (sessions + live friendly)."""
    info: dict = {
        "ip": ip,
        "ssid": "",
        "device_name": "",
        "model": "",
        "serial": "",
        "vehicle": "",
    }
    # Decoding with errors="replace" and regex matching can't raise, so a
    # malformed reply just leaves fields empty -- no blanket except needed.
    text = data.decode("ascii", errors="replace")
    aim_match = re.search(r"(AiM-[A-Za-z0-9_-]+)", text)
    if aim_match:
        info["ssid"] = aim_match.group(1)
    m = _IDENTITY_RE.search(text)
    if m:
        info["model"] = m.group(1)
        info["serial"] = m.group(2)
        info["vehicle"] = (m.group(3) or "").rstrip("\x00").rstrip()
    if len(data) > 0x54:
        raw_name = data[0x14:0x54].split(b"\x00")[0].decode("ascii", errors="replace")
        if raw_name and raw_name.isprintable():
            info["device_name"] = raw_name
    return info
