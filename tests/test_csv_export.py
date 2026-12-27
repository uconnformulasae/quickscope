"""parse_export_query: the shared query parsing behind both CSV export routes."""

from __future__ import annotations

import asyncio

import numpy as np
import pytest

from conftest import make_log
from services import csv_export
from services.csv_export import parse_export_query, streaming_csv_response
from state import channel_arrays


def test_splits_and_trims_channel_names():
    names, conversions = parse_export_query(" Speed, RPM ,,", None)

    assert names == ["Speed", "RPM"]
    assert conversions == {}


def test_parses_conversions():
    _, conversions = parse_export_query("Speed", '{"Speed": {"unit": "mph", "scale": 0.621371}}')

    assert conversions == {"Speed": ("mph", 0.621371, 0.0)}


@pytest.mark.parametrize("channels", ["", " , ,"])
def test_rejects_an_empty_channel_list(channels):
    with pytest.raises(ValueError, match="No channels specified"):
        parse_export_query(channels, None)


def test_rejects_malformed_conversions():
    with pytest.raises(ValueError, match="Malformed convert parameter"):
        parse_export_query("Speed", '{"Speed": {"scale": 2}}')


# ─── Interpolation onto the shared timebase ──────────────────────────────────


def _interp_reference(timestamps, values, timebase):
    """Straight per-channel interpolation, the formula the export must still match."""
    ts = np.asarray(timestamps, dtype=np.float64)
    vs = np.asarray(values, dtype=np.float64)
    out = np.full(len(timebase), np.nan)
    if len(ts) == 0:
        return out
    inside = (timebase >= ts[0]) & (timebase <= ts[-1])
    if len(ts) == 1:
        out[inside] = vs[0]
        return out
    t = timebase[inside]
    hi = np.clip(np.searchsorted(ts, t, side="right"), 1, len(ts) - 1)
    lo = hi - 1
    dt = ts[hi] - ts[lo]
    with np.errstate(invalid="ignore", divide="ignore"):
        frac = np.where(dt > 0, (t - ts[lo]) / dt, 1.0)
    out[inside] = vs[lo] + frac * (vs[hi] - vs[lo])
    return out


def _body(response):
    """The whole streamed body; ``StreamingResponse`` exposes it as an async iterator."""
    async def drain():
        return b"".join([chunk async for chunk in response.body_iterator])

    return asyncio.run(drain())


@pytest.mark.parametrize("chunk_rows", [1, 2, 7, 64, 100_000])
def test_chunked_interpolation_is_bit_identical(chunk_rows):
    """Interpolating a chunk at a time must not change one bit of any column."""
    from services import csv_export

    rng = np.random.default_rng(7)
    channels = {}
    for i in range(6):
        step = 1 + i * 3
        tcs = list(range(i * 5, 400, step))
        channels[f"c{i}"] = (tcs, rng.uniform(-50, 50, len(tcs)).tolist(), "u")
    # two channels recorded together, so they share a timestamp array
    channels["twin"] = (list(range(0, 400, 4)), rng.uniform(-5, 5, 100).tolist(), "u")
    channels["twin2"] = (list(range(0, 400, 4)), rng.uniform(-5, 5, 100).tolist(), "u")
    log = make_log(channels)

    series = {}
    for name in channels:
        ts, vals = channel_arrays(name, log.channels[name])
        finite = np.isfinite(vals)
        series[name] = (np.asarray(ts[finite], dtype=np.float64), vals[finite])
    timebase = np.unique(np.concatenate([ts for ts, _ in series.values()]))

    grouped = {}
    for name, (ts, vals) in series.items():
        grouped.setdefault(ts.tobytes(), []).append((name, vals))
    groups = [(series[m[0][0]][0], m) for m in grouped.values()]
    assert len(groups) < len(series)  # the twins really did share a group

    chunked = {name: [] for name in series}
    for start in range(0, len(timebase), chunk_rows):
        for name, column in csv_export._interp_chunk(
            groups, timebase[start:start + chunk_rows]
        ).items():
            chunked[name].append(column)

    for name, (ts, vals) in series.items():
        expected = _interp_reference(ts, vals, timebase)
        assert np.concatenate(chunked[name]).tobytes() == expected.tobytes(), name


def test_export_writes_blank_cells_and_crlf_rows():
    log = make_log({
        "A": ([0, 100, 200], [1.0, 2.0, 3.0], "V"),
        "B": ([100, 200], [10.0, 20.0], ""),
    })
    body = _body(streaming_csv_response(log, "run.xrk", ["A", "B"]))

    assert body == (
        b"Time (s),A (V),B\r\n"
        b"0.000000,1.00000,\r\n"
        b"0.100000,2.00000,10.00000\r\n"
        b"0.200000,3.00000,20.00000\r\n"
    )


def test_export_applies_conversions_and_renames_the_unit():
    log = make_log({"A": ([0, 100], [1.0, 2.0], "V")})
    body = _body(streaming_csv_response(
        log, "run.xrk", ["A"], conversions={"A": ("mV", 1000.0, -0.5)},
    ))

    assert body == b"Time (s),A (mV)\r\n0.000000,999.50000\r\n0.100000,1999.50000\r\n"


def test_export_quotes_a_header_a_spreadsheet_would_run_as_a_formula():
    log = make_log({"=cmd|' /c calc'!A1": ([0], [1.0], "")})
    body = _body(streaming_csv_response(log, "run.xrk", ["=cmd|' /c calc'!A1"]))

    assert body.startswith(b"Time (s),'=cmd|' /c calc'!A1\r\n")


def test_export_of_an_overflowing_conversion_still_writes_inf():
    log = make_log({"A": ([0, 100], [1e300, 1.0], "V")})
    body = _body(streaming_csv_response(
        log, "run.xrk", ["A"], conversions={"A": ("x", 1e300, 0.0)},
    ))

    assert body.splitlines()[1] == b"0.000000,inf"


def test_export_without_any_known_channel_is_rejected():
    log = make_log({"A": ([0], [1.0], "")})
    with pytest.raises(ValueError, match="None of the specified channels found"):
        streaming_csv_response(log, "run.xrk", ["nope"])


def _mixed_log():
    """Every interpolation branch at once: twins, one sample, no samples, gaps."""
    rng = np.random.default_rng(3)
    dense = list(range(0, 300, 3))
    return make_log({
        "twinA": (dense, rng.uniform(-9, 9, len(dense)).tolist(), "V"),
        "twinB": (dense, rng.uniform(-9, 9, len(dense)).tolist(), "V"),
        "odd": (list(range(5, 290, 7)), rng.uniform(-1e4, 1e4, 41).tolist(), "A"),
        "single": ([120], [2.5], "g"),
        "dropouts": ([0, 100, 200], [None, None, None], "x"),
        "huge": (dense, (rng.uniform(1, 2, len(dense)) * 1e300).tolist(), "V"),
    })


@pytest.mark.parametrize("chunk_rows", [1, 2, 7, 13])
def test_the_body_does_not_depend_on_the_chunk_size(monkeypatch, chunk_rows):
    """Chunking is an implementation detail: every size must emit the same bytes."""
    log = _mixed_log()
    names = ["twinA", "twinB", "odd", "single", "dropouts", "huge"]
    # `huge` * 1e300 overflows to inf, so fast and fallback chunks alternate.
    conversions = {"odd": ("mph", 2.5, -1.0), "huge": ("y", 1e300, 0.0)}

    def body():
        return _body(streaming_csv_response(log, "run.xrk", names, conversions=conversions))

    expected = body()
    monkeypatch.setattr(csv_export, "_EXPORT_CHUNK_ROWS", chunk_rows)
    assert body() == expected
    assert b"inf" in expected and expected.count(b"\r\n") > 1


def test_a_channel_with_no_finite_sample_exports_empty_cells():
    log = make_log({
        "A": ([0, 100], [1.0, 2.0], "V"),
        "gone": ([0, 100], [None, None], "V"),
    })
    body = _body(streaming_csv_response(log, "run.xrk", ["A", "gone"]))

    assert body == (
        b"Time (s),A (V),gone (V)\r\n"
        b"0.000000,1.00000,\r\n"
        b"0.100000,2.00000,\r\n"
    )


def test_a_single_sample_channel_holds_its_value_over_its_own_instant():
    log = make_log({"A": ([0, 100, 200], [1.0, 2.0, 3.0], ""), "one": ([100], [7.5], "")})
    body = _body(streaming_csv_response(log, "run.xrk", ["A", "one"]))

    assert body.splitlines() == [
        b"Time (s),A,one",
        b"0.000000,1.00000,",
        b"0.100000,2.00000,7.50000",
        b"0.200000,3.00000,",
    ]


def test_a_log_whose_channels_hold_nothing_exports_only_the_header():
    log = make_log({"empty": ([], [], "V")})
    body = _body(streaming_csv_response(log, "run.xrk", ["empty"]))

    assert body == b"Time (s),empty (V)\r\n"
