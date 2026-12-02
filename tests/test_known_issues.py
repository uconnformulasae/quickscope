"""Regression guards for bugs found in an earlier codebase audit.

Each test asserts the *correct* behavior. The bugs have all been fixed, so
these are ordinary passing tests now (none are ``xfail``); a failure here
means one of those bugs has come back.
"""

from __future__ import annotations

import pytest
from fastapi.testclient import TestClient

from conftest import make_log
from services import session_store
from state import channel_data, state


def _upload(c: TestClient, name: str = "run.xrk"):
    return c.post("/api/upload", files={"file": (name, b"x", "application/octet-stream")})


# ─── Session state ───────────────────────────────────────────────────────────


def test_second_upload_becomes_the_active_session(api_client, monkeypatch):
    """Uploading file B after file A (same run) must leave B loaded."""
    logs = {
        "a.xrk": make_log({"RPM": ([0, 10], [1.0, 2.0], "rpm")}),
        "b.xrk": make_log({"Speed": ([0, 10], [5.0, 6.0], "km/h")}),
    }
    current = {"n": "a.xrk"}
    monkeypatch.setattr("routes.analysis.parse_file", lambda *a, **k: logs[current["n"]])
    _upload(api_client, "a.xrk")
    current["n"] = "b.xrk"
    _upload(api_client, "b.xrk")
    res = api_client.get("/api/channels")
    assert res.status_code == 200
    assert [ch["name"] for ch in res.json()["channels"]] == ["Speed"]


def test_renaming_active_session_keeps_cache_valid(tmp_path):
    """``state.filename = ...`` re-puts the entry with an empty fingerprint,
    so the next ``get_valid`` evicts a perfectly good in-memory log."""
    from services.session_cache import session_cache

    f = tmp_path / "a.xrk"
    f.write_bytes(b"x")
    log = make_log({"RPM": ([0, 10], [1.0, 2.0], "rpm")})
    session_cache.put("A", log, "a.xrk", f)
    session_cache.set_active("A")
    state.filename = "renamed.xrk"
    assert session_cache.get_valid("A", f) is not None


# ─── Data fidelity ───────────────────────────────────────────────────────────


def test_dropout_samples_are_not_reported_as_zero():
    log = make_log({"Pack_Voltage": ([0, 10, 20], [300.0, float("nan"), 298.0], "V")})
    assert channel_data("Pack_Voltage", log.channels["Pack_Voltage"])["values"] == [300.0, None, 298.0]


def test_dropout_samples_can_be_dropped_for_numeric_consumers():
    log = make_log({"Pack_Voltage": ([0, 10, 20], [300.0, float("nan"), 298.0], "V")})
    data = channel_data("Pack_Voltage", log.channels["Pack_Voltage"], drop_gaps=True)
    assert data == {"timestamps": [0, 20], "values": [300.0, 298.0]}


def test_export_covers_the_full_session_not_just_densest_channel(api_client, parser_returns):
    """Timebase is picked by sample *count*, so a short high-rate channel
    truncates the export of a longer low-rate one."""
    fast = list(range(0, 5_001, 10))  # 100 Hz for 5 s  -> 501 samples
    slow = list(range(0, 20_001, 100))  # 10 Hz for 20 s -> 201 samples
    log = make_log(
        {
            "Fast": (fast, [1.0] * len(fast), "u"),
            "Slow": (slow, [2.0] * len(slow), "u"),
        }
    )
    parser_returns(log)
    _upload(api_client)
    rows = api_client.get("/api/export", params={"channels": "Fast,Slow"}).text.strip().splitlines()
    last_time_s = float(rows[-1].split(",")[0])
    assert last_time_s == pytest.approx(20.0), f"export stops at {last_time_s}s of a 20s session"


def test_gps_speed_is_matched_by_time_not_array_index(api_client, parser_returns):
    ts_pos = list(range(0, 1_001, 100))  # 10 Hz, 11 fixes
    ts_spd = list(range(0, 1_001, 200))  # 5 Hz, 6 samples; value == t / 100
    lat = [41.8 + i * 1e-5 for i in range(len(ts_pos))]
    lon = [-72.2 - i * 1e-5 for i in range(len(ts_pos))]
    log = make_log(
        {
            "GPS Latitude": (ts_pos, lat, "deg"),
            "GPS Longitude": (ts_pos, lon, "deg"),
            "GPS Speed": (ts_spd, [t / 100 for t in ts_spd], "m/s"),
        }
    )
    parser_returns(log)
    _upload(api_client)
    gps = api_client.get("/api/gps").json()["gps"]
    for t, speed in zip(gps["timestamps"], gps["speed"]):
        assert speed == pytest.approx(t / 100, abs=0.51), f"t={t} speed={speed}"


# ─── Resilience ──────────────────────────────────────────────────────────────


def test_corrupt_sessions_index_does_not_crash_startup():
    session_store.SESSIONS_FILE.write_text("{ truncated")
    assert session_store.list_sessions() == []


def test_garbage_upload_is_rejected_not_stored_as_an_empty_session(api_client):
    """libxrk returns an empty LogFile for non-XRK bytes instead of raising, so
    a corrupt/mislabelled file becomes a blank 0-channel session in the browser."""
    res = api_client.post(
        "/api/upload",
        files={"file": ("broken.xrk", b"\x00not an xrk" * 100, "application/octet-stream")},
    )
    assert res.status_code == 400  # rejected as bad input, not a 500 crash
    assert res.json()["detail"] == "Not a valid XRK/XRZ file"
    assert api_client.get("/api/sessions").json() == []
