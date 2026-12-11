"""
Post-process libxrk LogFile output for QuickScope chart compatibility.

Some AiM firmware corrupts the upper bits of the logger timecode stored in each
GPS record, so libxrk can emit GPS channels hundreds of millions of ms past the
session. The low 16 bits stay correct, so the fix is a multiple of 2^16, not
the first GPS sample: GPS often starts before or after the first logged sample,
and rebasing to it shifts GPS against every other channel.
"""

from __future__ import annotations

import pyarrow as pa
from libxrk import ChannelMetadata
from libxrk.base import LogFile

# Session-relative channel times stay well below one day in ms.
_EPOCH_THRESHOLD_MS = 86_400_000
# Only bits above this are corrupted; the true GPS time is congruent mod 2^16.
_GPS_TIMECODE_WRAP_MS = 1 << 16
# How far the last GPS record may land past the last logged sample.
_GPS_END_SLACK_MS = 2_000


def _is_gps_channel(name: str) -> bool:
    lowered = name.lower()
    return lowered.startswith("gps") or lowered.startswith("gps_")


def _session_duration_ms(log: LogFile) -> float:
    duration_ms = 0.0
    for name, table in log.channels.items():
        if _is_gps_channel(name) or table.num_rows == 0:
            continue
        last_tc = float(table["timecodes"][-1].as_py())
        if last_tc < _EPOCH_THRESHOLD_MS and last_tc > duration_ms:
            duration_ms = last_tc
    return duration_ms


def _needs_epoch_rebase(timecodes: list[int], duration_ms: float) -> bool:
    if not timecodes:
        return False
    min_tc = timecodes[0]
    max_tc = timecodes[-1]
    if min_tc >= _EPOCH_THRESHOLD_MS:
        return True
    if duration_ms > 0 and max_tc > duration_ms * 2:
        return True
    return False


def _rebase_table(table: pa.Table, offset: int) -> pa.Table:
    name = table.schema.names[1]
    meta = ChannelMetadata.from_field(table.schema.field(name))
    timecodes = [int(tc) - offset for tc in table["timecodes"].to_pylist()]
    values = table[name].to_pylist()

    time_field = pa.field("timecodes", pa.int64())
    value_field = pa.field(name, pa.float64(), metadata=meta.to_field_metadata())
    return pa.Table.from_arrays(
        [pa.array(timecodes, type=pa.int64()), pa.array(values, type=pa.float64())],
        schema=pa.schema([time_field, value_field]),
    )


def _gps_offset(first_tc: int, last_tc: int, duration_ms: float) -> int:
    """Offset that puts corrupted GPS timecodes back on the session clock.

    Picks the multiple of 2^16 that lands the last GPS record as late as
    possible without running past the end of the log. Without a session
    duration there is nothing to anchor to, so GPS starts at zero.
    """
    if duration_ms <= 0:
        return first_tc
    excess = last_tc - int(duration_ms) - _GPS_END_SLACK_MS
    wraps = -(-excess // _GPS_TIMECODE_WRAP_MS)
    return wraps * _GPS_TIMECODE_WRAP_MS


def normalize_libxrk_timestamps(log: LogFile) -> LogFile:
    """Move out-of-range GPS timecodes onto the session-relative clock."""
    duration_ms = _session_duration_ms(log)

    to_rebase: list[tuple[str, pa.Table, list]] = []
    for name, table in log.channels.items():
        if not _is_gps_channel(name) or table.num_rows == 0:
            continue
        timecodes = table["timecodes"].to_pylist()
        if _needs_epoch_rebase(timecodes, duration_ms):
            to_rebase.append((name, table, timecodes))
    if not to_rebase:
        return log

    # One shared offset for all GPS channels: they come from the same records,
    # so shifting them separately would pull them apart.
    first_tc = int(min(min(timecodes) for _, _, timecodes in to_rebase))
    last_tc = int(max(max(timecodes) for _, _, timecodes in to_rebase))
    offset = _gps_offset(first_tc, last_tc, duration_ms)
    for name, table, _ in to_rebase:
        log.channels[name] = _rebase_table(table, offset)

    return log
