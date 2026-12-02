"""Lap detection: device markers -> GPS loop closing -> beacon pulses."""

from __future__ import annotations

import pytest

from conftest import circuit_samples, make_log
from services import lap_detection as ld
from state import state


def _detect(log):
    return ld.detect_laps(log)


def test_device_laps_win_over_everything():
    log = make_log({"RPM": ([0, 10], [1.0, 2.0], "")}, laps=[(0, 1000), (1000, 2200)])
    laps, source = _detect(log)
    assert source == "device"
    assert [(l["startTime"], l["endTime"]) for l in laps] == [(0, 1000), (1000, 2200)]


def test_gps_loop_detection_finds_each_completed_lap():
    ts, lat, lon = circuit_samples(n_laps=3, lap_s=30, hz=10)
    laps = ld.from_gps(ts, lat, lon)
    assert len(laps) == 3
    assert [l["lapNumber"] for l in laps] == [1, 2, 3]
    for l in laps:
        assert l["source"] == "gps_auto"
        assert (l["endTime"] - l["startTime"]) == pytest.approx(30_000, abs=1_500)


def _paddock_start_session(n_laps=3, lap_s=30, hz=10, park_s=60):
    """Logger powered on in a paddock ~200 m from the track: park, drive to
    the circuit, lap it, then drive back. The paddock is never revisited
    during the laps."""
    ts_lap, lat_lap, lon_lap = circuit_samples(n_laps=n_laps, lap_s=lap_s, hz=hz)
    lat0, lon0 = lat_lap[0], lon_lap[0]
    pit_lat, pit_lon = lat0 - 0.0018, lon0  # ~200 m south of the track
    ts, lat, lon = [], [], []
    t = 0
    step = int(1000 / hz)
    for _ in range(park_s * hz):  # parked
        ts.append(t); lat.append(pit_lat); lon.append(pit_lon); t += step
    drive = 20 * hz  # 20 s out-lap to the circuit
    for i in range(drive):
        f = i / drive
        ts.append(t); lat.append(pit_lat + (lat0 - pit_lat) * f); lon.append(pit_lon); t += step
    for la, lo in zip(lat_lap, lon_lap):
        ts.append(t); lat.append(la); lon.append(lo); t += step
    for i in range(drive):  # in-lap back to the paddock
        f = i / drive
        ts.append(t); lat.append(lat0 + (pit_lat - lat0) * f); lon.append(pit_lon); t += step
    return ts, lat, lon


def test_gps_detection_from_a_paddock_start_finds_the_track_laps():
    """The first fix is the pit box, which the car never returns to while
    lapping -- using it as start/finish used to find zero laps."""
    ts, lat, lon = _paddock_start_session(n_laps=3, lap_s=30)
    laps = ld.from_gps(ts, lat, lon)
    assert len(laps) >= 2
    for l in laps:
        assert (l["endTime"] - l["startTime"]) == pytest.approx(30_000, abs=1_500)


def test_gps_detection_does_not_count_the_out_lap_as_lap_1():
    ts, lat, lon = _paddock_start_session(n_laps=3, lap_s=30, park_s=300)
    laps = ld.from_gps(ts, lat, lon)
    # Parked 5 min + 20 s out-lap: no lap may start before the car reached the track.
    assert laps and laps[0]["startTime"] >= 300_000


def test_gps_detection_needs_departure_before_return():
    """A parked car jittering near the start line is not doing laps."""
    n = 300
    ts = [i * 100 for i in range(n)]
    lat = [41.8 + (i % 3) * 1e-6 for i in range(n)]
    lon = [-72.2 + (i % 2) * 1e-6 for i in range(n)]
    assert ld.from_gps(ts, lat, lon) == []


def test_gps_detection_never_reports_laps_shorter_than_the_debounce():
    """4 s circuits are skipped individually; the lap clock keeps running, so a
    later crossing may still register -- but never as a sub-10 s lap."""
    ts, lat, lon = circuit_samples(n_laps=5, lap_s=4, hz=10)
    laps = ld.from_gps(ts, lat, lon)
    assert len(laps) < 5
    assert all((l["endTime"] - l["startTime"]) / 1000 >= ld.MIN_LAP_S for l in laps)


def test_gps_detection_drops_zero_fixes_and_needs_enough_points():
    assert ld.from_gps([0, 100], [41.8, 41.8], [-72.2, -72.2]) == []
    ts, lat, lon = circuit_samples(2, 30, 10)
    lat = [0.0 if i % 50 == 0 else v for i, v in enumerate(lat)]
    lon = [0.0 if i % 50 == 0 else v for i, v in enumerate(lon)]
    assert len(ld.from_gps(ts, lat, lon)) >= 1


def test_beacon_rising_edges_become_laps():
    ts = [i * 1000 for i in range(100)]
    values = [1.0 if i % 25 == 0 and i else 0.0 for i in range(100)]
    laps = ld.from_beacon(ts, values)
    assert [l["source"] for l in laps] == ["beacon_auto"] * 2
    assert [(l["startTime"], l["endTime"]) for l in laps] == [(25_000, 50_000), (50_000, 75_000)]


def test_beacon_time_before_the_first_pulse_is_the_out_lap_not_lap_1():
    """Logger on in the pits at t=0, first line crossing 6 min later: lap 1
    must run pulse 1 -> pulse 2, not boot -> pulse 1."""
    ts = [i * 1000 for i in range(600)]
    pulses = {360, 400, 440}
    values = [1.0 if i in pulses else 0.0 for i in range(600)]
    laps = ld.from_beacon(ts, values)
    assert [(l["lapNumber"], l["startTime"], l["endTime"]) for l in laps] == [
        (1, 360_000, 400_000),
        (2, 400_000, 440_000),
    ]


def test_beacon_flat_signal_and_short_signal_yield_nothing():
    assert ld.from_beacon(list(range(20)), [0.0] * 20) == []
    assert ld.from_beacon([0, 1, 2], [0.0, 1.0, 0.0]) == []


def test_fallback_chain_uses_gps_then_beacon_then_none():
    ts, lat, lon = circuit_samples(3, 30, 10)
    gps_log = make_log({"GPS Latitude": (ts, lat, "deg"), "GPS Longitude": (ts, lon, "deg")})
    laps, source = _detect(gps_log)
    assert source == "gps_auto" and len(laps) == 3

    bts = [i * 1000 for i in range(100)]
    bval = [1.0 if i % 25 == 0 and i else 0.0 for i in range(100)]
    beacon_log = make_log({"Lap Beacon": (bts, bval, "")})
    laps, source = _detect(beacon_log)
    assert source == "beacon_auto" and len(laps) == 2

    laps, source = _detect(make_log({"RPM": ([0, 10], [1.0, 2.0], "")}))
    assert (laps, source) == ([], "none")


_GPS_START_MS = 20_000


def _late_gps_log():
    """GPS gets its first fix 20 s into the session; no device lap markers."""
    ts, lat, lon = circuit_samples(3, 30, 10)
    ts = [t + _GPS_START_MS for t in ts]
    rpm_ts = list(range(0, 120_001, 100))
    return make_log({
        "RPM": (rpm_ts, [3000.0] * len(rpm_ts), "rpm"),
        "GPS Latitude": (ts, lat, "deg"),
        "GPS Longitude": (ts, lon, "deg"),
        "GPS Speed": (ts, [15.0] * len(ts), "m/s"),
    })


def test_gps_laps_stay_on_session_time_when_gps_starts_late():
    log = _late_gps_log()

    laps, source = ld.detect_laps(log)

    assert source == "gps_auto" and len(laps) >= 2
    # Laps are ~30 s apart starting from the first fix, on the session clock.
    assert laps[0]["startTime"] >= _GPS_START_MS
    assert laps[0]["endTime"] - laps[0]["startTime"] == pytest.approx(30_000, abs=1_500)


def test_gps_trail_uses_session_time(api_client, monkeypatch):
    log = _late_gps_log()
    state.activate("s1", log, "late.xrk")

    gps = api_client.get("/api/gps").json()["gps"]

    assert gps["timestamps"][0] == _GPS_START_MS
    assert len(gps["timestamps"]) == len(gps["lat"]) == len(gps["lon"]) == len(gps["speed"])
    assert gps["speed"][0] == 15.0 and gps["speedUnits"] == "m/s"


def test_haversine_known_distance():
    # 0.01 deg of latitude ~ 1.112 km
    assert ld._haversine_m(41.0, -72.0, 41.01, -72.0) == pytest.approx(1111.9, abs=2)
    assert ld._haversine_m(41.0, -72.0, 41.0, -72.0) == 0.0
