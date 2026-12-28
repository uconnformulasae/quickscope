"""Recent AiM device reachability — shared by session pull and live streaming.

Race Studio probes once when you select the logger, then reuses that identity
for live data and downloads. QuickScope mirrors that: any successful UDP
discovery or TCP session listing refreshes this cache so live WebSocket
connect can skip a redundant UDP round-trip.
"""

from __future__ import annotations

import logging
import threading
import time
from dataclasses import dataclass, replace
from typing import Any

from config import DATA_DIR
from services.json_store import load_json, save_json

logger = logging.getLogger(__name__)

_DEFAULT_MAX_AGE_S = 120.0
PIN_FILE = DATA_DIR / "aim_device_pin.json"

_lock = threading.Lock()
_cached: "CachedDevice | None" = None
# Serial of the logger this install has connected to; None until read from disk.
_pinned_serial: str | None = None


@dataclass(frozen=True)
class CachedDevice:
    ip: str
    model: str = ""
    serial: str = ""
    vehicle: str = ""
    device_name: str = ""
    ssid: str = ""
    updated_monotonic: float = 0.0

    def age_s(self) -> float:
        return time.monotonic() - self.updated_monotonic


def record_from_parsed(info: dict[str, Any]) -> None:
    """Record fields from ``parse_discovery_text`` / ``discover_device``."""
    ip = str(info.get("ip") or "").strip()
    if not ip:
        return
    entry = CachedDevice(
        ip=ip,
        model=str(info.get("model") or ""),
        serial=str(info.get("serial") or ""),
        vehicle=str(info.get("vehicle") or ""),
        device_name=str(info.get("device_name") or ""),
        ssid=str(info.get("ssid") or ""),
        updated_monotonic=time.monotonic(),
    )
    with _lock:
        global _cached
        _cached = entry


def record_tcp_device(ip: str) -> None:
    """Refresh IP (and timestamp) after a successful TCP connect to port 2000."""
    ip = ip.strip()
    if not ip:
        return
    with _lock:
        global _cached
        now = time.monotonic()
        if _cached is not None and _cached.ip == ip:
            _cached = replace(_cached, updated_monotonic=now)
        else:
            _cached = CachedDevice(ip=ip, updated_monotonic=now)
        # Pin here rather than at discovery: status polling probes every few
        # seconds on its own, while a TCP session means the user went to this
        # device to list or stream.
        if _cached.serial:
            _pin_serial(_cached.serial)


def get_cached(*, max_age_s: float = _DEFAULT_MAX_AGE_S) -> CachedDevice | None:
    with _lock:
        entry = _cached
    if entry is None:
        return None
    if entry.age_s() > max_age_s:
        return None
    return entry


def pinned_serial() -> str:
    """Serial of the logger this install has connected to, or ``""``.

    Pinning survives restarts and a new DHCP address: it is how discovery
    tells our logger from anyone else who answers the broadcast.
    """
    global _pinned_serial
    with _lock:
        if _pinned_serial is None:
            stored = load_json(PIN_FILE, lambda data: isinstance(data, dict))
            _pinned_serial = str((stored or {}).get("serial") or "")
        return _pinned_serial


def pin_device(serial: str) -> None:
    """Remember ``serial`` as the logger, after a TCP session with it."""
    serial = serial.strip()
    if not serial:
        return
    with _lock:
        _pin_serial(serial)


def _pin_serial(serial: str) -> None:
    """Remember ``serial`` as the logger. Call with ``_lock`` held."""
    global _pinned_serial
    if serial == _pinned_serial:
        return
    _pinned_serial = serial
    try:
        save_json(PIN_FILE, {"serial": serial})
    except OSError as exc:
        # The pin is a defence, not a feature: a read-only data dir must not
        # stop the connect that is already open.
        logger.warning("AiM device pin: could not write %s: %s", PIN_FILE.name, exc)


def forget_device() -> None:
    """Drop the remembered address, keeping the pin.

    The next dial then re-resolves, so a device IP the user just saved in
    Settings takes effect at once instead of after the cache expires.
    """
    with _lock:
        global _cached
        _cached = None


def clear_cache_for_tests() -> None:
    with _lock:
        global _cached, _pinned_serial
        _cached = None
        _pinned_serial = None
        PIN_FILE.unlink(missing_ok=True)
