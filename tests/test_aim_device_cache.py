"""Tests for shared AiM device cache (live + session pull)."""

from services import aim_device_cache
from services.aim_device_cache import (
    forget_device,
    pin_device,
    get_cached,
    pinned_serial,
    record_from_parsed,
    record_tcp_device,
)


def test_fresh_cache_returned() -> None:
    record_from_parsed({"ip": "10.0.0.1", "model": "EVO5", "serial": "123"})
    cached = get_cached(max_age_s=60.0)
    assert cached is not None
    assert cached.ip == "10.0.0.1"
    assert cached.model == "EVO5"


def test_tcp_refresh_preserves_identity() -> None:
    record_from_parsed({"ip": "10.0.0.1", "model": "EVO5", "vehicle": "CT17"})
    record_tcp_device("10.0.0.1")
    cached = get_cached()
    assert cached is not None
    assert cached.model == "EVO5"
    assert cached.vehicle == "CT17"


def test_a_connect_pins_the_logger_until_another_one_is_connected() -> None:
    assert pinned_serial() == ""

    record_from_parsed({"ip": "10.0.0.1", "model": "EVO5", "serial": "00740"})
    record_tcp_device("10.0.0.1")

    # The pin outlives the remembered address, which expires after minutes.
    assert pinned_serial() == "00740"

    record_from_parsed({"ip": "10.0.0.1", "model": "EVO5", "serial": "00999"})
    record_tcp_device("10.0.0.1")
    assert pinned_serial() == "00999"


def test_a_connect_to_an_unidentified_address_pins_nothing() -> None:
    record_tcp_device("10.0.0.1")

    assert pinned_serial() == ""


def test_forget_device_keeps_the_pin() -> None:
    record_from_parsed({"ip": "10.0.0.1", "serial": "00740"})
    record_tcp_device("10.0.0.1")

    forget_device()

    assert get_cached() is None
    assert pinned_serial() == "00740"


def test_a_pinned_logger_survives_a_restart(monkeypatch, tmp_path):
    monkeypatch.setattr(aim_device_cache, "PIN_FILE", tmp_path / "aim_device_pin.json")
    pin_device("00740")

    # What a fresh process sees: nothing in memory, the pin on disk.
    monkeypatch.setattr(aim_device_cache, "_pinned_serial", None)

    assert pinned_serial() == "00740"
