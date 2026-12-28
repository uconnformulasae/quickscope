"""Streaming CSV export for parsed XRK logs."""

from __future__ import annotations

import csv
import io
import json
import math
from typing import Iterable

import numpy as np
from fastapi.responses import StreamingResponse

from sanitize import MAX_UNIT_LEN, clean_text, csv_safe_cell
from services.csv_format import format_rows, formattable, reference_rows
from state import channel_arrays, channel_meta
from services.xrk_export import content_disposition, quickscope_export_basename

_EXPORT_CHUNK_ROWS = 5000


def parse_export_query(
    channels: str, convert: str | None,
) -> tuple[list[str], dict[str, tuple[str, float, float]]]:
    """Channel names and conversions from the export routes' ``channels``/``convert`` params.

    ``convert`` is JSON ``{name: {"unit", "scale", "offset"}}``. Raises
    ``ValueError`` (with a user-facing message) when either is unusable.
    """
    conversions: dict[str, tuple[str, float, float]] = {}
    if convert:
        try:
            parsed = json.loads(convert)
            if not isinstance(parsed, dict):
                raise ValueError
            for cname, spec in parsed.items():
                unit = clean_text(str(spec["unit"]), max_len=MAX_UNIT_LEN, truncate=True)
                scale, offset = float(spec["scale"]), float(spec.get("offset", 0.0))
                if not (math.isfinite(scale) and math.isfinite(offset)):
                    raise ValueError("non-finite conversion")
                conversions[cname] = (unit, scale, offset)
        except (ValueError, TypeError, KeyError, AttributeError) as exc:
            raise ValueError("Malformed convert parameter") from exc

    names = [n.strip() for n in channels.split(",") if n.strip()]
    if not names:
        raise ValueError("No channels specified")
    return names, conversions


def _interp_chunk(groups, chunk):
    """``{name: column}`` for one slice of the timebase.

    Channels recorded together share one timestamp array, so the search and the
    interpolation weights are computed once per group rather than per channel.
    """
    columns = {}
    rows = len(chunk)
    for ts, members in groups:
        if len(ts) == 0:
            for name, _ in members:
                columns[name] = np.full(rows, np.nan)
            continue
        # `inside` is a contiguous run: both the timebase and ts are sorted.
        begin = np.searchsorted(chunk, ts[0], side="left")
        end = np.searchsorted(chunk, ts[-1], side="right")
        inner = chunk[begin:end]
        if len(ts) == 1:
            for name, vs in members:
                column = np.full(rows, np.nan)
                column[begin:end] = vs[0]
                columns[name] = column
            continue
        hi = np.clip(np.searchsorted(ts, inner, side="right"), 1, len(ts) - 1)
        lo = hi - 1
        dt = ts[hi] - ts[lo]
        with np.errstate(invalid="ignore", divide="ignore"):
            frac = np.where(dt > 0, (inner - ts[lo]) / dt, 1.0)
        for name, vs in members:
            column = np.full(rows, np.nan)
            column[begin:end] = vs[lo] + frac * (vs[hi] - vs[lo])
            columns[name] = column
    return columns


def streaming_csv_response(
    log,
    filename: str | None,
    channel_names: Iterable[str],
    aim_session_id: str | None = None,
    conversions: dict[str, tuple[str, float, float]] | None = None,
) -> StreamingResponse:
    """Build a streaming CSV download for ``channel_names`` from a parsed log.

    ``conversions`` maps channel name -> ``(unit, scale, offset)``; matching
    columns are written as ``value * scale + offset`` under ``unit``.

    Rows are interpolated and formatted a chunk at a time, so the first bytes
    leave before the whole table exists and memory does not track its size.
    """
    series = {}
    for name in channel_names:
        if name in log.channels:
            ts, vals = channel_arrays(name, log.channels[name])
            finite = np.isfinite(vals)  # sensor dropouts are not exported
            series[name] = (np.asarray(ts[finite], dtype=np.float64), vals[finite])

    if not series:
        raise ValueError("None of the specified channels found")

    # Channels on the same timestamps, as (timestamps, [(name, values), ...]).
    by_timestamps: dict[bytes, tuple[np.ndarray, list]] = {}
    for name, (ts, vals) in series.items():
        by_timestamps.setdefault(ts.tobytes(), (ts, []))[1].append((name, vals))
    groups = list(by_timestamps.values())

    timebase = np.unique(np.concatenate([ts for ts, _ in groups]))

    headers = ["Time (s)"]
    scaling = []
    for name in series:
        unit = channel_meta(name, log.channels[name])["units"]
        convert = conversions.get(name) if conversions else None
        if convert:
            unit = convert[0]
        headers.append(f"{name} ({unit})" if unit else name)
        scaling.append((name, convert))
    precs = [6] + [5] * len(scaling)

    def _csv_chunks():
        header = io.StringIO()
        # Channel names and units come from the XRK file or the request; a
        # leading "=" would run as a formula when the CSV is opened in Excel.
        csv.writer(header).writerow([csv_safe_cell(h) for h in headers])
        yield header.getvalue().encode("utf-8")

        for start in range(0, len(timebase), _EXPORT_CHUNK_ROWS):
            chunk = timebase[start:start + _EXPORT_CHUNK_ROWS]
            interpolated = _interp_chunk(groups, chunk)
            columns = [chunk / 1000]
            for name, convert in scaling:
                column = interpolated[name]
                if convert:
                    _, scale, offset = convert
                    with np.errstate(over="ignore"):  # an overflow is written as inf
                        column = column * scale + offset
                columns.append(column)
            emit = format_rows if formattable(columns, precs) else reference_rows
            yield emit(columns, precs)

    basename = quickscope_export_basename(filename, aim_session_id)

    return StreamingResponse(
        _csv_chunks(),
        media_type="text/csv",
        headers={"Content-Disposition": content_disposition(f"{basename}_export.csv")},
    )
