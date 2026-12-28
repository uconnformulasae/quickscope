"""End-to-end API workflow against a synthetic session (no .xrk, no hardware).

Drives the real FastAPI app through the same sequence a user follows in the UI:
launch -> upload -> browse -> analyse -> export -> rename -> relaunch -> delete.
The parser is stubbed to return a known three-lap log, so every assertion can be
checked against values we constructed rather than "whatever the parser gave us".
"""

from __future__ import annotations

import csv
import io
import json

import pytest
from fastapi.testclient import TestClient

from conftest import LocalTestClient, make_log
from parsers import parse_cache
from services import session_store
from services.session_cache import session_cache
from state import state

FAKE_XRK = ("run1.xrk", b"not-a-real-xrk", "application/octet-stream")


def upload(client: TestClient, name: str = "run1.xrk", content: bytes = b"bytes"):
    return client.post("/api/upload", files={"file": (name, content, "application/octet-stream")})


# ─── Launch state ────────────────────────────────────────────────────────────


def test_fresh_launch_has_no_sessions_and_no_active_log(client_with_synthetic_log):
    c = client_with_synthetic_log
    assert c.get("/api/sessions").json() == []
    for path in ("/api/channels", "/api/laps", "/api/gps"):
        assert c.get(path).status_code == 400, path
    assert c.get("/api/data", params={"channels": "RPM"}).status_code == 400
    assert c.get("/api/export", params={"channels": "RPM"}).status_code == 400


def test_settings_defaults_are_exposed_on_launch(client_with_synthetic_log):
    body = client_with_synthetic_log.get("/api/settings").json()
    assert body["aim_device_ip"] == "10.0.0.1"
    assert body["aim_device_port"] == 2000
    assert "railway_url" not in body


def test_health_route_identifies_the_backend(api_client):
    res = api_client.get("/api/health")

    assert res.status_code == 200
    assert res.json() == {"app": "quickscope"}


# ─── Upload ──────────────────────────────────────────────────────────────────


def test_upload_returns_session_info(client_with_synthetic_log):
    res = upload(client_with_synthetic_log)
    assert res.status_code == 200
    info = res.json()

    assert info["metadata"]["driver"] == "Test Driver"
    assert info["metadata"]["venue"] == "Test Track"
    assert info["metadata"]["vehicle"] == "CT17"
    assert info["lapCount"] == 3
    assert info["recordedAt"] == "2026-10-05T14:30:00"
    names = [c["name"] for c in info["channels"]]
    assert names == sorted(names)
    assert set(names) == {"RPM", "Throttle_Pos", "GPS Latitude", "GPS Longitude", "GPS Speed"}

    by_name = {c["name"]: c for c in info["channels"]}
    assert by_name["RPM"]["sampleCount"] == 9001
    assert by_name["RPM"]["sampleRateHz"] == pytest.approx(100.0, abs=0.1)
    assert by_name["Throttle_Pos"]["sampleRateHz"] == pytest.approx(50.0, abs=0.1)
    assert by_name["RPM"]["units"] == "rpm"
    # duration comes from non-GPS channels
    assert info["durationMs"] == 90_000
    assert info["totalSamples"] == sum(c["sampleCount"] for c in info["channels"])


def test_upload_persists_file_and_index_entry(client_with_synthetic_log, isolated_data_dir):
    upload(client_with_synthetic_log)

    sessions = client_with_synthetic_log.get("/api/sessions").json()
    assert len(sessions) == 1
    entry = sessions[0]
    assert entry["filename"] == "run1.xrk"
    assert entry["source"] == "manual_upload"
    assert entry["lap_count"] == 3
    assert entry["duration_s"] == 90
    assert entry["driver_name"] == "Test Driver"

    stored_file = isolated_data_dir / "sessions" / "run1.xrk"
    assert stored_file.read_bytes() == b"bytes"
    on_disk = json.loads((isolated_data_dir / "sessions.json").read_text())
    assert [s["id"] for s in on_disk] == [entry["id"]]


def test_upload_makes_session_active(client_with_synthetic_log):
    upload(client_with_synthetic_log)
    assert state.loaded
    assert state.filename == "run1.xrk"
    assert state.session_id == client_with_synthetic_log.get("/api/sessions").json()[0]["id"]


def test_second_upload_becomes_the_active_session(api_client, monkeypatch):
    """Uploading file B after file A (same run) must leave B loaded."""
    logs = {
        "a.xrk": make_log({"RPM": ([0, 10], [1.0, 2.0], "rpm")}),
        "b.xrk": make_log({"Speed": ([0, 10], [5.0, 6.0], "km/h")}),
    }
    current = {"n": "a.xrk"}
    monkeypatch.setattr("routes.analysis.parse_file", lambda *a, **k: logs[current["n"]])
    upload(api_client, "a.xrk")
    current["n"] = "b.xrk"
    upload(api_client, "b.xrk")
    res = api_client.get("/api/channels")
    assert res.status_code == 200
    assert [ch["name"] for ch in res.json()["channels"]] == ["Speed"]


def test_reupload_same_filename_does_not_duplicate(client_with_synthetic_log):
    upload(client_with_synthetic_log)
    upload(client_with_synthetic_log)
    assert len(client_with_synthetic_log.get("/api/sessions").json()) == 1


def test_case_variant_upload_replaces_the_same_session(client_with_synthetic_log, isolated_data_dir):
    """Windows and default macOS volumes treat A.xrk and a.xrk as one file."""
    first = upload(client_with_synthetic_log, "run1.xrk", b"one").json()
    second = upload(client_with_synthetic_log, "RUN1.XRK", b"two").json()

    assert second["sessionId"] == first["sessionId"]
    sessions = client_with_synthetic_log.get("/api/sessions").json()
    assert [s["filename"] for s in sessions] == ["run1.xrk"]
    files = sorted(p.name for p in (isolated_data_dir / "sessions").iterdir())
    assert files == ["run1.xrk"]
    assert (isolated_data_dir / "sessions" / "run1.xrk").read_bytes() == b"two"


def test_reupload_of_a_different_log_refreshes_the_index_entry(api_client, monkeypatch, isolated_data_dir):
    logs = iter([
        make_log({"RPM": ([0, 10_000], [1.0, 2.0], "rpm")}),
        make_log(
            {"RPM": ([0, 90_000], [1.0, 2.0], "rpm")},
            laps=[(0, 45_000), (45_000, 90_000)],
            metadata={
                "Vehicle": "CT18", "Driver": "Other Driver", "Venue": "Other Track",
                "Log Date": "11/06/2026", "Log Time": "09:15:00",
            },
        ),
    ])
    monkeypatch.setattr("routes.analysis.parse_file", lambda *a, **k: next(logs))
    upload(api_client)
    upload(api_client)
    [entry] = api_client.get("/api/sessions").json()

    assert {k: entry[k] for k in (
        "duration_s", "lap_count", "track_name", "driver_name", "vehicle_name", "recorded_at",
    )} == {
        "duration_s": 90.0,
        "lap_count": 2,
        "track_name": "Other Track",
        "driver_name": "Other Driver",
        "vehicle_name": "CT18",
        "recorded_at": "2026-11-06T09:15:00",
    }


def test_reupload_over_a_device_pull_keeps_the_device_date(client_with_synthetic_log):
    pulled = session_store.add_session(
        filename="run1.xrk", source="aim_device", recorded_at="2026-10-01T14:30:00",
    )
    upload(client_with_synthetic_log)
    [entry] = client_with_synthetic_log.get("/api/sessions").json()

    assert entry["id"] == pulled["id"]
    assert entry["recorded_at"] == "2026-10-01T14:30:00"


@pytest.mark.parametrize(
    ("bad_parse", "status"),
    [
        pytest.param(lambda *a, **k: (_ for _ in ()).throw(RuntimeError("corrupt")), 500, id="parser-raises"),
        pytest.param(lambda *a, **k: type("EmptyLog", (), {"channels": {}})(), 400, id="no-channels"),
    ],
)
def test_failed_reupload_keeps_existing_session_file(
    client_with_synthetic_log, isolated_data_dir, monkeypatch, bad_parse, status
):
    c = client_with_synthetic_log
    upload(c)
    stored_file = isolated_data_dir / "sessions" / "run1.xrk"
    assert stored_file.read_bytes() == b"bytes"

    monkeypatch.setattr("routes.analysis.parse_file", bad_parse)
    res = c.post("/api/upload", files={"file": ("run1.xrk", b"garbage", "application/octet-stream")})

    assert res.status_code == status
    assert stored_file.read_bytes() == b"bytes"
    assert [p.name for p in stored_file.parent.iterdir()] == ["run1.xrk"]
    assert len(c.get("/api/sessions").json()) == 1


@pytest.mark.parametrize(
    ("name", "status"),
    [("notes.txt", 400), ("run.csv", 400), ("run", 400), ("run.xrk.exe", 400), ("", 422)],
)
def test_upload_rejects_non_xrk_extensions(client_with_synthetic_log, name, status):
    res = client_with_synthetic_log.post(
        "/api/upload", files={"file": (name, b"x", "application/octet-stream")}
    )
    assert res.status_code == status
    assert client_with_synthetic_log.get("/api/sessions").json() == []


def test_upload_accepts_uppercase_extension(client_with_synthetic_log):
    assert upload(client_with_synthetic_log, "RUN.XRK").status_code == 200


def test_upload_sanitizes_path_traversal(client_with_synthetic_log, isolated_data_dir):
    res = upload(client_with_synthetic_log, "../../evil name!.xrk")
    assert res.status_code == 200
    entry = client_with_synthetic_log.get("/api/sessions").json()[0]
    assert "/" not in entry["filename"] and "\\" not in entry["filename"]
    assert entry["filename"].endswith(".xrk")
    saved = list((isolated_data_dir / "sessions").iterdir())
    assert len(saved) == 1
    assert saved[0].parent == isolated_data_dir / "sessions"
    assert not (isolated_data_dir.parent / "evil name!.xrk").exists()


def test_upload_parse_failure_cleans_up(api_client, monkeypatch, isolated_data_dir):
    def boom(*_a, **_k):
        raise ValueError("corrupt")

    monkeypatch.setattr("routes.analysis.parse_file", boom)
    res = upload(api_client, "bad.xrk")
    assert res.status_code == 500
    assert api_client.get("/api/sessions").json() == []
    assert not (isolated_data_dir / "sessions" / "bad.xrk").exists()
    assert not state.loaded
    log = api_client.get("/api/uploads/log").json()["entries"]
    assert log[0]["status"] == "parse_failed"
    assert log[0]["filename"] == "bad.xrk"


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
    assert not list(parse_cache.CACHE_DIR.glob("*.qsarrow"))  # nothing kept for it either


def test_upload_log_records_success_newest_first(client_with_synthetic_log):
    upload(client_with_synthetic_log, "a.xrk")
    upload(client_with_synthetic_log, "b.xrk")
    entries = client_with_synthetic_log.get("/api/uploads/log").json()["entries"]
    assert [e["filename"] for e in entries] == ["b.xrk", "a.xrk"]
    assert {e["status"] for e in entries} == {"ok"}
    assert all(e["size"] == 5 for e in entries)


# ─── Channels & data ─────────────────────────────────────────────────────────


def test_channels_lists_every_channel_with_unique_colors_and_units(client_with_synthetic_log):
    upload(client_with_synthetic_log)
    channels = client_with_synthetic_log.get("/api/channels").json()["channels"]
    assert [c["name"] for c in channels] == sorted(c["name"] for c in channels)
    assert [c["index"] for c in channels] == list(range(len(channels)))
    assert len({c["color"] for c in channels}) == len(channels)
    units = {c["name"]: c["units"] for c in channels}
    assert units["GPS Speed"] == "m/s"
    assert units["Throttle_Pos"] == "%"


def test_data_returns_aligned_monotonic_series(client_with_synthetic_log):
    upload(client_with_synthetic_log)
    res = client_with_synthetic_log.get("/api/data", params={"channels": "RPM,Throttle_Pos"})
    body = res.json()
    assert set(body) == {"RPM", "Throttle_Pos"}
    for name, series in body.items():
        assert len(series["timestamps"]) == len(series["values"]) > 0, name
        assert series["timestamps"] == sorted(series["timestamps"]), name
    assert body["RPM"]["timestamps"][0] == 0
    assert body["RPM"]["timestamps"][-1] == 90_000
    assert body["RPM"]["values"][0] == 3000.0


def test_data_ignores_unknown_channels_and_whitespace(client_with_synthetic_log):
    upload(client_with_synthetic_log)
    body = client_with_synthetic_log.get(
        "/api/data", params={"channels": " RPM , Nope ,, "}
    ).json()
    assert list(body) == ["RPM"]


def test_data_requires_channels_param(client_with_synthetic_log):
    upload(client_with_synthetic_log)
    assert client_with_synthetic_log.get("/api/data").status_code == 422


def _two_sessions(api_client, monkeypatch):
    logs = {
        "one.xrk": make_log({"RPM": ([0, 10], [1.0, 2.0], "rpm")}),
        "two.xrk": make_log({"Speed": ([0, 10], [7.0, 8.0], "km/h")}),
    }

    def parse(path, *_a, **_k):
        return logs[path.name if hasattr(path, "name") else str(path)]

    def parse_upload(path, *_a, **_k):
        # Uploads are parsed from a temp file: ".upload-<hex>-<name>".
        return logs[str(path).rsplit("-", 1)[-1]]

    monkeypatch.setattr("routes.analysis.parse_file", lambda p, *a, **k: (
        parse_upload(p) if ".upload-" in str(p) else parse(p)
    ))
    ids = {}
    for name in logs:
        res = api_client.post("/api/upload", files={"file": (name, b"bytes", "application/octet-stream")})
        assert res.status_code == 200, res.text
        ids[name] = res.json()["sessionId"]
    return ids


def test_data_routes_answer_for_the_named_session_not_the_last_loaded(api_client, monkeypatch):
    # "two" was loaded last, as if by another window.
    ids = _two_sessions(api_client, monkeypatch)

    named = api_client.get("/api/data", params={"channels": "RPM,Speed", "session_id": ids["one.xrk"]})
    unnamed = api_client.get("/api/data", params={"channels": "RPM,Speed"})
    channels = api_client.get("/api/channels", params={"session_id": ids["one.xrk"]})

    assert list(named.json()) == ["RPM"]
    assert list(unnamed.json()) == ["Speed"]  # no id: the active session, as before
    assert [c["name"] for c in channels.json()["channels"]] == ["RPM"]


def test_named_session_is_reparsed_when_it_left_the_cache(api_client, monkeypatch):
    ids = _two_sessions(api_client, monkeypatch)
    session_cache.evict(ids["one.xrk"])

    res = api_client.get("/api/laps", params={"session_id": ids["one.xrk"]})

    assert res.status_code == 200
    assert api_client.get("/api/data", params={"channels": "Speed"}).json() != {}  # "two" is still active


def test_data_route_with_an_unknown_session_id_is_a_404(api_client, monkeypatch):
    _two_sessions(api_client, monkeypatch)

    assert api_client.get("/api/gps", params={"session_id": "nope"}).status_code == 404


# ─── Laps & GPS ──────────────────────────────────────────────────────────────


def test_laps_prefer_device_markers(client_with_synthetic_log):
    upload(client_with_synthetic_log)
    body = client_with_synthetic_log.get("/api/laps").json()
    assert body["source"] == "device"
    assert [(l["startTime"], l["endTime"]) for l in body["laps"]] == [
        (0, 30_000),
        (30_000, 60_000),
        (60_000, 90_000),
    ]
    assert [l["lapNumber"] for l in body["laps"]] == [0, 1, 2]


def test_laps_fall_back_to_gps_when_device_has_none(api_client, monkeypatch, synthetic_log, isolated_data_dir):
    synthetic_log.laps = synthetic_log.laps.slice(0, 0)
    monkeypatch.setattr("routes.analysis.parse_file", lambda *a, **k: synthetic_log)
    upload(api_client)
    body = api_client.get("/api/laps").json()
    assert body["source"] == "gps_auto"
    assert len(body["laps"]) >= 2
    for prev, nxt in zip(body["laps"], body["laps"][1:]):
        assert prev["endTime"] <= nxt["startTime"] + 1
    assert all(l["endTime"] > l["startTime"] for l in body["laps"])


def test_gps_returns_track_with_relative_time(client_with_synthetic_log):
    upload(client_with_synthetic_log)
    gps = client_with_synthetic_log.get("/api/gps").json()["gps"]
    n = len(gps["lat"])
    assert n == len(gps["lon"]) == len(gps["speed"]) == len(gps["timestamps"]) > 100
    assert gps["timestamps"][0] == 0
    assert all(41.79 < v < 41.81 for v in gps["lat"])
    assert all(-72.21 < v < -72.19 for v in gps["lon"])
    assert min(gps["speed"]) >= 15.0


def test_gps_reports_speed_units(client_with_synthetic_log):
    upload(client_with_synthetic_log)
    gps = client_with_synthetic_log.get("/api/gps").json()["gps"]
    assert gps["speedUnits"] == "m/s"


def test_gps_is_null_when_session_has_no_gps(api_client, monkeypatch, isolated_data_dir):
    log = make_log({"RPM": ([0, 10, 20], [1.0, 2.0, 3.0], "rpm")})
    monkeypatch.setattr("routes.analysis.parse_file", lambda *a, **k: log)
    upload(api_client)
    assert api_client.get("/api/gps").json() == {"gps": None}


def test_gps_drops_zero_fixes(api_client, monkeypatch, isolated_data_dir):
    ts = [0, 100, 200, 300]
    log = make_log(
        {
            "GPS Latitude": (ts, [0.0, 41.8, 41.8001, 0.0], "deg"),
            "GPS Longitude": (ts, [0.0, -72.2, -72.2001, 0.0], "deg"),
        }
    )
    monkeypatch.setattr("routes.analysis.parse_file", lambda *a, **k: log)
    upload(api_client)
    gps = api_client.get("/api/gps").json()["gps"]
    assert len(gps["lat"]) == 2
    assert gps["timestamps"] == [100 - 0, 200 - 0]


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
    upload(api_client)
    gps = api_client.get("/api/gps").json()["gps"]
    for t, speed in zip(gps["timestamps"], gps["speed"]):
        assert speed == pytest.approx(t / 100, abs=0.51), f"t={t} speed={speed}"


# ─── Export ──────────────────────────────────────────────────────────────────


def _export(c: TestClient, channels: str):
    res = c.get("/api/export", params={"channels": channels})
    assert res.status_code == 200
    return res, list(csv.reader(io.StringIO(res.text)))


def test_export_csv_shape_headers_and_download_name(client_with_synthetic_log):
    upload(client_with_synthetic_log)
    res, rows = _export(client_with_synthetic_log, "RPM,Throttle_Pos")

    assert res.headers["content-type"].startswith("text/csv")
    assert res.headers["content-disposition"] == 'attachment; filename="run1_export.csv"'
    assert rows[0] == ["Time (s)", "RPM (rpm)", "Throttle_Pos (%)"]
    assert len(rows) - 1 == 9001  # timebase = RPM (100 Hz)
    assert rows[1] == ["0.000000", "3000.00000", "0.00000"]
    assert float(rows[-1][0]) == pytest.approx(90.0)


def test_export_applies_display_unit_conversion(client_with_synthetic_log):
    upload(client_with_synthetic_log)
    convert = json.dumps({"RPM": {"unit": "krpm", "scale": 0.001, "offset": 1}})
    res = client_with_synthetic_log.get("/api/export", params={"channels": "RPM,Throttle_Pos", "convert": convert})
    assert res.status_code == 200
    rows = list(csv.reader(io.StringIO(res.text)))
    assert rows[0] == ["Time (s)", "RPM (krpm)", "Throttle_Pos (%)"]
    assert float(rows[1][1]) == pytest.approx(3000 * 0.001 + 1)
    assert rows[1][2] == "0.00000"


def test_export_rejects_malformed_convert(client_with_synthetic_log):
    upload(client_with_synthetic_log)
    res = client_with_synthetic_log.get("/api/export", params={"channels": "RPM", "convert": "not json"})
    assert res.status_code == 400


def test_export_interpolates_slower_channel_onto_timebase(client_with_synthetic_log):
    upload(client_with_synthetic_log)
    _, rows = _export(client_with_synthetic_log, "RPM,Throttle_Pos")
    # Throttle samples every 20 ms. At t=10ms (row 2) the value is halfway
    # between throttle[0]=0 and throttle[1]=1.
    assert rows[2][0] == "0.010000"
    assert float(rows[2][2]) == pytest.approx(0.5, abs=1e-4)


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
    upload(api_client)
    rows = api_client.get("/api/export", params={"channels": "Fast,Slow"}).text.strip().splitlines()
    last_time_s = float(rows[-1].split(",")[0])
    assert last_time_s == pytest.approx(20.0), f"export stops at {last_time_s}s of a 20s session"


def test_export_matches_point_interpolation_and_blanks_outside_each_span(api_client, monkeypatch):
    """The vectorised export must give exactly what state.interpolate gives
    per row, and leave a channel blank outside its own time span."""
    from state import interpolate

    log = make_log({
        "Fast": (list(range(0, 1001, 10)), [float(i % 7) for i in range(101)], ""),
        "Slow": ([200, 450, 451, 700], [1.0, 5.0, 5.0, -3.0], ""),  # duplicate-ish edge
    })
    monkeypatch.setattr("routes.analysis.parse_file", lambda *a, **k: log)
    upload(api_client)
    _, rows = _export(api_client, "Fast,Slow")

    slow_ts, slow_vs = [200, 450, 451, 700], [1.0, 5.0, 5.0, -3.0]
    for row in rows[1:]:
        t_ms = round(float(row[0]) * 1000)
        if 200 <= t_ms <= 700:
            assert float(row[2]) == pytest.approx(interpolate(slow_ts, slow_vs, t_ms), abs=1e-5)
        else:
            assert row[2] == ""
    assert len(rows) - 1 == len({*range(0, 1001, 10), 200, 450, 451, 700})


def test_export_errors(client_with_synthetic_log):
    upload(client_with_synthetic_log)
    c = client_with_synthetic_log
    assert c.get("/api/export", params={"channels": ""}).status_code == 400
    assert c.get("/api/export", params={"channels": " , "}).status_code == 400
    assert c.get("/api/export", params={"channels": "Nope"}).status_code == 400
    assert c.get("/api/export").status_code == 422


def test_export_skips_unknown_channels_but_keeps_valid_ones(client_with_synthetic_log):
    upload(client_with_synthetic_log)
    _, rows = _export(client_with_synthetic_log, "Nope,RPM")
    assert rows[0] == ["Time (s)", "RPM (rpm)"]


def test_session_export_without_active_log(client_with_synthetic_log):
    upload(client_with_synthetic_log)
    sid = client_with_synthetic_log.get("/api/sessions").json()[0]["id"]

    session_cache.clear()
    state.clear()

    res = client_with_synthetic_log.get(
        f"/api/sessions/{sid}/export",
        params={"channels": "RPM,Throttle_Pos"},
    )
    assert res.status_code == 200
    rows = list(csv.reader(io.StringIO(res.text)))
    assert rows[0] == ["Time (s)", "RPM (rpm)", "Throttle_Pos (%)"]


def test_session_file_download(client_with_synthetic_log, isolated_data_dir):
    upload(client_with_synthetic_log)
    sid = client_with_synthetic_log.get("/api/sessions").json()[0]["id"]
    entry = client_with_synthetic_log.get("/api/sessions").json()[0]

    res = client_with_synthetic_log.get(f"/api/sessions/{sid}/file")
    assert res.status_code == 200
    assert 'filename="run1.xrk"' in res.headers["content-disposition"]
    assert len(res.content) > 0
    on_disk = isolated_data_dir / "sessions" / entry["filename"]
    assert res.content == on_disk.read_bytes()


def test_session_file_download_decompresses_xrz(client_with_synthetic_log, isolated_data_dir):
    import zlib

    payload = b"synthetic-xrk-bytes"
    xrz_name = "pulled.xrz"
    xrz_path = isolated_data_dir / "sessions" / xrz_name
    xrz_path.write_bytes(zlib.compress(payload))

    entry = session_store.add_session(
        filename=xrz_name,
        source="aim_device",
        aim_session_id="Endurance",
        local_path=str(xrz_path),
    )
    sid = entry["id"]

    res = client_with_synthetic_log.get(f"/api/sessions/{sid}/file")
    assert res.status_code == 200
    assert res.content == payload
    assert 'filename="Endurance.xrk"' in res.headers["content-disposition"]


def test_session_export_errors(client_with_synthetic_log):
    upload(client_with_synthetic_log)
    sid = client_with_synthetic_log.get("/api/sessions").json()[0]["id"]
    c = client_with_synthetic_log
    assert c.get(f"/api/sessions/{sid}/export", params={"channels": ""}).status_code == 400
    assert c.get(f"/api/sessions/nope/export", params={"channels": "RPM"}).status_code == 404


def test_non_ascii_session_name_exports_instead_of_500(client_with_synthetic_log):
    sid = upload(client_with_synthetic_log, "run1.xrk").json()["sessionId"]
    session_store.update_session(sid, aim_session_id="Zürich_été")

    res = client_with_synthetic_log.get(f"/api/sessions/{sid}/export", params={"channels": "RPM"})

    assert res.status_code == 200
    disposition = res.headers["content-disposition"]
    assert "filename*=UTF-8''Z%C3%BCrich_%C3%A9t%C3%A9_export.csv" in disposition
    assert 'filename="Z_rich__t__export.csv"' in disposition
    assert res.text.splitlines()[0] == "Time (s),RPM (rpm)"


# ─── Derived channels ────────────────────────────────────────────────────────

SERIES = {"A": {"timestamps": [0, 1000, 2000], "values": [1.0, 2.0, 3.0]}}


def evaluate(c: TestClient, expression: str, channels: dict | None = None):
    return c.post(
        "/api/derived/evaluate",
        json={"expression": expression, "channels": SERIES if channels is None else channels},
    )


def test_derived_scales_channel(client_with_synthetic_log):
    res = evaluate(
        client_with_synthetic_log,
        "a = channels['A']\n"
        "result = {'timestamps': a['timestamps'], 'values': [v * 2 for v in a['values']]}",
    )
    assert res.status_code == 200
    assert res.json() == {"timestamps": [0, 1000, 2000], "values": [2.0, 4.0, 6.0]}


def test_derived_helper_function_can_read_top_level_variables(client_with_synthetic_log):
    res = evaluate(
        client_with_synthetic_log,
        "a = channels['A']\n"
        "gain = 3\n"
        "def scale(v):\n"
        "    return v * gain\n"
        "result = {'timestamps': a['timestamps'], 'values': [scale(v) for v in a['values']]}",
    )
    assert res.status_code == 200
    assert res.json()["values"] == [3.0, 6.0, 9.0]


def test_derived_can_use_numpy_math_and_interpolate(client_with_synthetic_log):
    res = evaluate(
        client_with_synthetic_log,
        "a = channels['A']\n"
        "ts = np.array(a['timestamps'])\n"
        "vals = np.array(a['values']) ** 2\n"
        "mid = interpolate(a, 500)\n"
        "result = {'timestamps': ts, 'values': vals + math.floor(mid)}",
    )
    assert res.status_code == 200
    assert res.json()["values"] == [2.0, 5.0, 10.0]


def test_derived_drops_non_finite_points(client_with_synthetic_log):
    res = evaluate(
        client_with_synthetic_log,
        "result = {'timestamps': [0, 1000, 2000, 3000, float('nan')], "
        "'values': [1.0, float('nan'), float('inf'), -float('inf'), 5.0]}",
    )
    assert res.status_code == 200
    assert res.json() == {"timestamps": [0.0], "values": [1.0]}


@pytest.mark.parametrize(
    "expression, fragment",
    [
        ("x = 1", "result"),
        ("result = 5", "dict"),
        ("result = {'timestamps': [1]}", "dict"),
        ("result = {'timestamps': [1, 2], 'values': [1]}", ""),
        ("this is not python", "Execution error"),
        ("result = 1 / 0", "ZeroDivisionError"),
        ("import os", "not allowed"),
        ("open('/etc/passwd')", "Execution error"),
        ("__import__('os')", "not allowed"),
    ],
)
def test_derived_rejects_bad_scripts(client_with_synthetic_log, expression, fragment):
    res = evaluate(client_with_synthetic_log, expression)
    assert res.status_code == 400
    assert fragment in res.json()["detail"]


def test_derived_rejects_oversized_expression(client_with_synthetic_log):
    res = evaluate(client_with_synthetic_log, "x" * 50_001)
    assert res.status_code == 400
    assert "too long" in res.json()["detail"]


# ─── Session browser actions ─────────────────────────────────────────────────


def test_load_session_after_backend_restart_reparses_from_disk(
    monkeypatch, synthetic_log, isolated_data_dir
):
    """Quit and relaunch: in-memory cache is empty, sessions.json + file remain."""
    from main import app

    monkeypatch.setattr("routes.analysis.parse_file", lambda *a, **k: synthetic_log)
    monkeypatch.setattr("routes.sessions.parse_file", lambda *a, **k: synthetic_log)

    with LocalTestClient(app) as c:
        upload(c)
        session_id = c.get("/api/sessions").json()[0]["id"]

    # --- "restart" ---
    session_cache.clear()
    state.clear()

    with LocalTestClient(app) as c:
        assert [s["id"] for s in c.get("/api/sessions").json()] == [session_id]
        assert c.get("/api/channels").status_code == 400  # nothing active yet
        res = c.post(f"/api/sessions/{session_id}/load")
        assert res.status_code == 200
        assert res.json()["lapCount"] == 3
        assert len(c.get("/api/channels").json()["channels"]) == 5


def test_load_unknown_session_is_404(client_with_synthetic_log):
    assert client_with_synthetic_log.post("/api/sessions/nope/load").status_code == 404


def test_load_session_with_missing_file_is_reported(client_with_synthetic_log, isolated_data_dir):
    upload(client_with_synthetic_log)
    sid = client_with_synthetic_log.get("/api/sessions").json()[0]["id"]
    (isolated_data_dir / "sessions" / "run1.xrk").unlink()
    session_cache.clear()
    res = client_with_synthetic_log.post(f"/api/sessions/{sid}/load")
    assert res.status_code == 400
    assert res.json()["detail"] == "Session file not available locally. Pull it first."


def test_rename_moves_file_and_updates_index(client_with_synthetic_log, isolated_data_dir):
    upload(client_with_synthetic_log)
    sid = client_with_synthetic_log.get("/api/sessions").json()[0]["id"]

    res = client_with_synthetic_log.post(f"/api/sessions/{sid}/rename", json={"filename": "Heat 2"})
    assert res.status_code == 200
    assert res.json()["filename"] == "Heat_2.xrk"  # sanitized + original extension kept
    sessions_dir = isolated_data_dir / "sessions"
    assert not (sessions_dir / "run1.xrk").exists()
    assert (sessions_dir / "Heat_2.xrk").read_bytes() == b"bytes"
    assert client_with_synthetic_log.get("/api/sessions").json()[0]["aim_session_id"] == "Heat_2"


def test_rename_keeps_the_cache_pointing_at_the_renamed_file(
    client_with_synthetic_log, isolated_data_dir
):
    """A cache entry left fingerprinted on the old path would make the next
    lookup evict the session and drop it as the active one."""
    upload(client_with_synthetic_log)
    sid = client_with_synthetic_log.get("/api/sessions").json()[0]["id"]

    client_with_synthetic_log.post(f"/api/sessions/{sid}/rename", json={"filename": "Heat 2"})

    new_path = isolated_data_dir / "sessions" / "Heat_2.xrk"
    assert session_cache.get_valid(sid, new_path) is not None
    assert state.session_id == sid
    assert state.filename == "Heat_2.xrk"


def test_rename_conflict_and_missing(client_with_synthetic_log):
    upload(client_with_synthetic_log, "a.xrk")
    upload(client_with_synthetic_log, "b.xrk")
    sessions = {s["filename"]: s["id"] for s in client_with_synthetic_log.get("/api/sessions").json()}
    res = client_with_synthetic_log.post(
        f"/api/sessions/{sessions['a.xrk']}/rename", json={"filename": "b.xrk"}
    )
    assert res.status_code == 409
    assert client_with_synthetic_log.post(
        "/api/sessions/nope/rename", json={"filename": "x.xrk"}
    ).status_code == 404


def test_rename_to_same_name_is_allowed(client_with_synthetic_log):
    upload(client_with_synthetic_log)
    sid = client_with_synthetic_log.get("/api/sessions").json()[0]["id"]
    res = client_with_synthetic_log.post(f"/api/sessions/{sid}/rename", json={"filename": "run1.xrk"})
    assert res.status_code == 200


def test_rename_to_a_case_variant_of_another_session_conflicts(client_with_synthetic_log):
    upload(client_with_synthetic_log, "a.xrk")
    b = upload(client_with_synthetic_log, "b.xrk").json()

    res = client_with_synthetic_log.post(
        f"/api/sessions/{b['sessionId']}/rename", json={"filename": "A.xrk"},
    )
    assert res.status_code == 409


def test_rename_never_overwrites_a_file_the_index_does_not_know(
    client_with_synthetic_log, isolated_data_dir,
):
    sid = upload(client_with_synthetic_log, "a.xrk").json()["sessionId"]
    stray = isolated_data_dir / "sessions" / "stray.xrk"
    stray.write_bytes(b"someone's data")

    res = client_with_synthetic_log.post(f"/api/sessions/{sid}/rename", json={"filename": "stray.xrk"})

    assert res.status_code == 409
    assert stray.read_bytes() == b"someone's data"
    assert session_store.get_session(sid)["filename"] == "a.xrk"


def test_failed_rename_leaves_file_and_index_in_step(
    client_with_synthetic_log, isolated_data_dir, monkeypatch,
):
    sid = upload(client_with_synthetic_log, "a.xrk").json()["sessionId"]

    def boom(*_a, **_k):
        raise OSError("disk full")

    monkeypatch.setattr(session_store, "save_json", boom)
    res = client_with_synthetic_log.post(f"/api/sessions/{sid}/rename", json={"filename": "b.xrk"})

    assert res.status_code == 500
    assert (isolated_data_dir / "sessions" / "a.xrk").exists()
    assert not (isolated_data_dir / "sessions" / "b.xrk").exists()
    assert state.filename == "a.xrk"


def test_delete_session_removes_file_index_and_active_state(
    client_with_synthetic_log, isolated_data_dir
):
    upload(client_with_synthetic_log)
    sid = client_with_synthetic_log.get("/api/sessions").json()[0]["id"]

    assert client_with_synthetic_log.delete(f"/api/sessions/{sid}").json() == {"ok": True}
    assert client_with_synthetic_log.get("/api/sessions").json() == []
    assert not (isolated_data_dir / "sessions" / "run1.xrk").exists()
    assert not state.loaded
    assert client_with_synthetic_log.get("/api/channels").status_code == 400
    assert client_with_synthetic_log.delete(f"/api/sessions/{sid}").status_code == 404


def test_delete_session_drops_its_parse_cache(client_with_synthetic_log, isolated_data_dir):
    upload(client_with_synthetic_log)
    sid = client_with_synthetic_log.get("/api/sessions").json()[0]["id"]
    bundle = parse_cache.bundle_path(isolated_data_dir / "sessions" / "run1.xrk")
    bundle.parent.mkdir(parents=True, exist_ok=True)
    bundle.write_bytes(b"cached parse")

    client_with_synthetic_log.delete(f"/api/sessions/{sid}")

    assert not bundle.exists()


def test_delete_inactive_session_keeps_active_one(client_with_synthetic_log):
    upload(client_with_synthetic_log, "a.xrk")
    upload(client_with_synthetic_log, "b.xrk")
    sessions = {s["filename"]: s["id"] for s in client_with_synthetic_log.get("/api/sessions").json()}
    client_with_synthetic_log.post(f"/api/sessions/{sessions['b.xrk']}/load")
    client_with_synthetic_log.delete(f"/api/sessions/{sessions['a.xrk']}")
    assert state.filename == "b.xrk"
    assert client_with_synthetic_log.get("/api/channels").status_code == 200


def test_switching_sessions_changes_active_log(api_client, monkeypatch, isolated_data_dir):
    logs = {
        "a.xrk": make_log({"RPM": ([0, 10], [1.0, 2.0], "rpm")}),
        "b.xrk": make_log({"Speed": ([0, 10], [5.0, 6.0], "km/h")}),
    }
    current = {"name": "a.xrk"}
    monkeypatch.setattr("routes.analysis.parse_file", lambda *a, **k: logs[current["name"]])
    monkeypatch.setattr("routes.sessions.parse_file", lambda p, *a, **k: logs[p.name])

    upload(api_client, "a.xrk")
    current["name"] = "b.xrk"
    upload(api_client, "b.xrk")
    ids = {s["filename"]: s["id"] for s in api_client.get("/api/sessions").json()}

    current["name"] = "a.xrk"
    api_client.post(f"/api/sessions/{ids['a.xrk']}/load")
    assert [ch["name"] for ch in api_client.get("/api/channels").json()["channels"]] == ["RPM"]
    current["name"] = "b.xrk"
    api_client.post(f"/api/sessions/{ids['b.xrk']}/load")
    assert [ch["name"] for ch in api_client.get("/api/channels").json()["channels"]] == ["Speed"]


def test_active_session_survives_other_sessions_filling_the_cache(client_with_synthetic_log):
    """Exporting or pulling other sessions must not unload the one on screen."""
    active = upload(client_with_synthetic_log, "active.xrk").json()["sessionId"]
    for i in range(6):
        session_cache.put(f"other-{i}", object(), f"other-{i}.xrk")

    assert state.session_id == active
    res = client_with_synthetic_log.get("/api/data", params={"channels": "RPM"})
    assert res.status_code == 200 and len(res.json()["RPM"]["values"]) == 9001


# ─── Settings ────────────────────────────────────────────────────────────────


def test_settings_update_persists_and_ignores_unknown_keys(
    client_with_synthetic_log, isolated_data_dir
):
    c = client_with_synthetic_log
    res = c.put(
        "/api/settings",
        json={"aim_device_ip": "192.168.1.50", "aim_device_port": 2001, "evil": "x"},
    )
    assert res.status_code == 200
    assert res.json()["aim_device_ip"] == "192.168.1.50"
    assert "evil" not in res.json()

    assert c.get("/api/settings").json()["aim_device_port"] == 2001
    stored = json.loads((isolated_data_dir / "settings.json").read_text())
    assert stored["aim_device_ip"] == "192.168.1.50"
    assert "evil" not in stored


def test_saving_a_device_ip_drops_the_remembered_address(client_with_synthetic_log):
    from services import aim_device_cache
    from services.aim_discovery import resolve_device_host

    aim_device_cache.record_from_parsed({"ip": "10.0.0.77", "serial": "00740"})

    client_with_synthetic_log.put("/api/settings", json={"aim_device_ip": "10.0.0.1"})

    # The address the user just saved decides the next dial, not an address a
    # broadcast reply left behind.
    assert aim_device_cache.get_cached() is None
    assert resolve_device_host() == "10.0.0.1"


def test_settings_partial_update_keeps_other_values(client_with_synthetic_log):
    c = client_with_synthetic_log
    c.put("/api/settings", json={"aim_device_ip": "1.2.3.4"})
    c.put("/api/settings", json={"aim_wifi_ssid": "MyNet"})
    body = c.get("/api/settings").json()
    assert body["aim_device_ip"] == "1.2.3.4"
    assert body["aim_wifi_ssid"] == "MyNet"


# ─── Cross-cutting ───────────────────────────────────────────────────────────


def test_unknown_route_is_404(client_with_synthetic_log):
    assert client_with_synthetic_log.get("/api/does-not-exist").status_code == 404


def test_cloud_sync_routes_no_longer_exist(client_with_synthetic_log):
    c = client_with_synthetic_log
    upload(c)
    sid = c.get("/api/sessions").json()[0]["id"]
    assert c.post("/api/sessions/sync").status_code in (404, 405)
    assert c.post(f"/api/sessions/{sid}/pull").status_code in (404, 405)


def test_session_entries_carry_no_cloud_fields(client_with_synthetic_log):
    upload(client_with_synthetic_log)
    entry = client_with_synthetic_log.get("/api/sessions").json()[0]
    assert "remote_id" not in entry and "sync_status" not in entry
    assert entry["source"] == "manual_upload"


def test_startup_migrates_cloud_sync_era_index(isolated_data_dir):
    """Sessions written by Railway-synced versions are cleaned on the next launch."""
    from main import app

    local = session_store.session_file_path("kept.xrk")
    local.write_bytes(b"x")
    entries = [
        {"id": "keep", "filename": "kept.xrk", "local_path": str(local), "source": "railway",
         "sync_status": "synced", "remote_id": 3, "aim_session_id": "kept"},
        {"id": "ghost", "filename": "ghost.xrk", "local_path": None, "source": "railway",
         "sync_status": "remote_only", "remote_id": 4, "aim_session_id": "ghost"},
        {"id": "plain", "filename": "plain.xrk", "local_path": None, "source": "manual_upload",
         "aim_session_id": "plain"},
    ]
    session_store.SESSIONS_FILE.write_text(json.dumps(entries))

    with LocalTestClient(app) as c:
        sessions = {s["id"]: s for s in c.get("/api/sessions").json()}

    assert set(sessions) == {"keep", "plain"}  # ghost had no file and can never be opened
    assert sessions["keep"]["source"] == "manual_upload"
    assert all("sync_status" not in s and "remote_id" not in s for s in sessions.values())


def test_legacy_railway_url_is_dropped_from_settings(client_with_synthetic_log, isolated_data_dir):
    (isolated_data_dir / "settings.json").write_text(
        json.dumps({"railway_url": "https://x.up.railway.app/api/v1", "aim_device_ip": "10.9.9.9"})
    )
    body = client_with_synthetic_log.get("/api/settings").json()
    assert body["aim_device_ip"] == "10.9.9.9"
    assert "railway_url" not in body
    assert "railway_url" not in json.loads((isolated_data_dir / "settings.json").read_text())

    res = client_with_synthetic_log.put("/api/settings", json={"railway_url": "https://again", "aim_device_port": 2002})
    assert "railway_url" not in res.json()


def test_gps_preview_endpoint(client_with_synthetic_log):
    upload(client_with_synthetic_log)
    sid = client_with_synthetic_log.get("/api/sessions").json()[0]["id"]
    res = client_with_synthetic_log.get(f"/api/sessions/{sid}/gps-preview")
    assert res.status_code == 200
    assert "preview" in res.json()
    assert client_with_synthetic_log.get("/api/sessions/nope/gps-preview").status_code == 404


@pytest.mark.parametrize("script", [
    "result = {'timestamps': [0], 'values': [len(().__class__.__base__.__subclasses__())]}",
    "import os\nresult = None",
    "g = (i for i in [1])\nx = g.gi_frame.f_globals",
    "x = '{0.__class__}'.format(1)",
    "np.save('/tmp/x', [1])",
])
def test_derived_rejects_sandbox_escapes(client_with_synthetic_log, script):
    assert evaluate(client_with_synthetic_log, script).status_code == 400


def test_derived_timeout_without_sigalrm(client_with_synthetic_log, monkeypatch):
    monkeypatch.setattr("routes.analysis._EVAL_TIMEOUT_SECONDS", 1)
    res = evaluate(client_with_synthetic_log, "while True:\n    pass")
    assert res.status_code == 400 and "timed out" in res.json()["detail"]
