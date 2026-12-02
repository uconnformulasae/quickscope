"""
Post-process libxrk LogFile output for QuickScope chart compatibility.

libxrk emits GPS-derived channels with wall-clock millisecond timecodes while
regular channels use session-relative milliseconds. The chart x-axis is always
0..durationMs, so epoch GPS samples never fall in view unless rebased.
"""

from __future__ import annotations

import pyarrow as pa
import pyarrow.compute as pc
from libxrk import ChannelMetadata
from libxrk.base import LogFile

# Session-relative channel times stay well below one day in ms.
_EPOCH_THRESHOLD_MS = 86_400_000


def _is_gps_channel(name: str) -> bool:
    return name.lower().startswith("gps")


def _session_duration_ms(log: LogFile) -> float:
    duration_ms = 0.0
    for name, table in log.channels.items():
        if _is_gps_channel(name) or table.num_rows == 0:
            continue
        last_tc = float(table["timecodes"][-1].as_py())
        if last_tc < _EPOCH_THRESHOLD_MS and last_tc > duration_ms:
            duration_ms = last_tc
    return duration_ms


def _needs_epoch_rebase(timecodes: pa.ChunkedArray, duration_ms: float) -> bool:
    if timecodes[0].as_py() >= _EPOCH_THRESHOLD_MS:
        return True
    return duration_ms > 0 and timecodes[-1].as_py() > duration_ms * 2


def _rebase_table(table: pa.Table, offset: int) -> pa.Table:
    name = table.schema.names[1]
    meta = ChannelMetadata.from_field(table.schema.field(name))
    timecodes = pc.subtract(pc.cast(table["timecodes"], pa.int64()), pa.scalar(offset, pa.int64()))

    time_field = pa.field("timecodes", pa.int64())
    value_field = pa.field(name, pa.float64(), metadata=meta.to_field_metadata())
    return pa.Table.from_arrays(
        [timecodes, pc.cast(table[name], pa.float64())],
        schema=pa.schema([time_field, value_field]),
    )


def normalize_libxrk_timestamps(log: LogFile) -> LogFile:
    """Rebase epoch GPS timecodes to session-relative milliseconds."""
    duration_ms = _session_duration_ms(log)

    to_rebase = [
        (name, table) for name, table in log.channels.items()
        if _is_gps_channel(name)
        and table.num_rows > 0
        and _needs_epoch_rebase(table["timecodes"], duration_ms)
    ]
    if not to_rebase:
        return log

    # One shared offset: the earliest timecode across ALL rebased channels, so
    # no channel is pushed below zero by whichever one dict order visited first.
    offset = int(min(pc.min(table["timecodes"]).as_py() for _, table in to_rebase))
    for name, table in to_rebase:
        log.channels[name] = _rebase_table(table, offset)

    return log
