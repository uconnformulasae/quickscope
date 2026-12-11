"""Tests for moving corrupted libxrk GPS timecodes onto the session clock."""

from __future__ import annotations

import pyarrow as pa
from libxrk import ChannelMetadata
from libxrk.base import LogFile

from parsers.libxrk_fixup import normalize_libxrk_timestamps

_EPOCH_GPS_MS = 1_464_818_460_000_000


def _channel_table(name: str, timecodes: list[int], values: list[float]) -> pa.Table:
    meta = ChannelMetadata(units="m/s" if name == "GPS Speed" else "", dec_pts=0, interpolate=True)
    time_field = pa.field("timecodes", pa.int64())
    value_field = pa.field(name, pa.float64(), metadata=meta.to_field_metadata())
    return pa.Table.from_arrays(
        [pa.array(timecodes, type=pa.int64()), pa.array(values, type=pa.float64())],
        schema=pa.schema([time_field, value_field]),
    )


# Upper-bit corruption seen in tests/fixtures/endurance_CT16-EV_Standardized_a_5816.xrk.
_CORRUPT_BITS = (1 << 29) + (1 << 17)
_SESSION_END_MS = 1_630_968


def _session_with_gps(true_gps_tc: list[int]) -> LogFile:
    return LogFile(
        channels={
            "RPM": _channel_table("RPM", [0, 800_000, _SESSION_END_MS], [3000.0, 3100.0, 3200.0]),
            "GPS Speed": _channel_table(
                "GPS Speed",
                [tc + _CORRUPT_BITS for tc in true_gps_tc],
                [float(i) for i in range(len(true_gps_tc))],
            ),
        },
        laps=pa.table({"num": [], "start_time": [], "end_time": []}),
        metadata={},
        file_name="test.xrk",
    )


def test_corrupted_gps_timecodes_return_to_session_clock():
    # GPS starts before the first logged sample, as in the fixture.
    true_tc = [-2_204, 7_379, 7_419, 1_630_875]
    log = _session_with_gps(true_tc)

    normalized = normalize_libxrk_timestamps(log)

    assert normalized.channels["GPS Speed"]["timecodes"].to_pylist() == true_tc


def test_gps_that_starts_late_is_not_pulled_to_zero():
    true_tc = [45_000, 45_040, 1_630_000]
    log = _session_with_gps(true_tc)

    normalized = normalize_libxrk_timestamps(log)

    assert normalized.channels["GPS Speed"]["timecodes"].to_pylist() == true_tc


def test_gps_that_stops_before_the_log_ends_stays_inside_the_session():
    true_tc = [0, 40, 1_580_000]
    log = _session_with_gps(true_tc)

    normalized = normalize_libxrk_timestamps(log)

    assert normalized.channels["GPS Speed"]["timecodes"].to_pylist() == true_tc


def test_epoch_rebase_uses_one_offset_for_all_gps_channels():
    """With no logged channels to anchor to, GPS starts at zero, and every GPS
    channel shares the offset rather than taking whichever one dict order
    visited first."""
    late = _EPOCH_GPS_MS + 5_000
    log = LogFile(
        channels={
            # Visited first, but starts 5 s after GPS Speed.
            "GPS Altitude": _channel_table("GPS Altitude", [late, late + 100], [10.0, 11.0]),
            "GPS Speed": _channel_table(
                "GPS Speed", [_EPOCH_GPS_MS, _EPOCH_GPS_MS + 100], [1.0, 2.0],
            ),
        },
        laps=pa.table({"num": [], "start_time": [], "end_time": []}),
        metadata={},
        file_name="test.xrk",
    )

    normalized = normalize_libxrk_timestamps(log)
    assert normalized.channels["GPS Speed"]["timecodes"].to_pylist() == [0, 100]
    assert normalized.channels["GPS Altitude"]["timecodes"].to_pylist() == [5_000, 5_100]
