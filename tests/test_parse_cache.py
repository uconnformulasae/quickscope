"""A parsed session is written once and mapped on every later launch."""

from __future__ import annotations

from pathlib import Path

import pyarrow as pa
import pytest

from conftest import fixture_xrk
from parsers import bundle, isolated, libxrk_parse_to_bundle, parse_cache, parse_xrk
from parsers.isolated import ParseError


@pytest.fixture(autouse=True)
def _libxrk_only(monkeypatch: pytest.MonkeyPatch):
    """The cache sits on the libxrk path; the dev-Windows DLL has its own."""
    monkeypatch.setenv("QUICKSCOPE_PARSER", "libxrk")


def _ipc_bytes(table: pa.Table) -> bytes:
    """Schema, field metadata and buffers. ``Table.equals`` is no use: channels
    carry NaN for dropouts, and NaN never equals itself."""
    sink = pa.BufferOutputStream()
    with pa.ipc.new_stream(sink, table.schema) as writer:
        writer.write_table(table)
    return sink.getvalue().to_pybytes()


def _assert_same_log(got, want) -> None:
    assert list(got.channels) == list(want.channels)
    for name, table in want.channels.items():
        assert _ipc_bytes(got.channels[name]) == _ipc_bytes(table), name
    assert (got.laps is None) == (want.laps is None)
    if want.laps is not None:
        assert _ipc_bytes(got.laps) == _ipc_bytes(want.laps)
    assert got.metadata == want.metadata


def _log(channels: dict[str, list[tuple[int, float]]], **kw):
    from libxrk import ChannelMetadata
    from libxrk.base import LogFile

    tables = {}
    for name, rows in channels.items():
        meta = ChannelMetadata(units="rpm").to_field_metadata()
        tables[name] = pa.Table.from_arrays(
            [pa.array([t for t, _ in rows], pa.int64()), pa.array([v for _, v in rows], pa.float64())],
            schema=pa.schema([
                pa.field("timecodes", pa.int64()),
                pa.field(name, pa.float64(), metadata=meta),
            ]),
        )
    return LogFile(tables, kw.get("laps"), kw.get("metadata", {"Vehicle": "CT16"}), kw.get("file_name", "a.xrk"))


def _session(where: Path, body: bytes = b"x" * 2048) -> Path:
    where.mkdir(parents=True, exist_ok=True)
    p = where / "run.xrk"
    p.write_bytes(body)
    return p


def test_a_bundle_round_trips_a_log_byte_for_byte(tmp_path: Path):
    log = _log({"RPM": [(0, 1.5), (10, float("nan"))], "Speed": [(0, 3.0)]},
               metadata={"Vehicle": "CT16", "Laps": [1, 2], "Comment": None})
    dest = tmp_path / "b.qsarrow"

    bundle.write(log, dest)

    _assert_same_log(bundle.read(dest), log)
    assert bundle.read(dest).file_name == log.file_name


def test_a_cached_session_is_not_parsed_again(monkeypatch: pytest.MonkeyPatch, tmp_path: Path):
    path = _session(tmp_path)
    bundle.write(_log({"RPM": [(0, 1.0)]}), parse_cache.bundle_path(path))

    def _no_child(*_a, **_k):
        raise AssertionError("a cached parse must not reach the child")

    monkeypatch.setattr(isolated, "run", _no_child)

    assert list(parse_xrk(path).channels) == ["RPM"]


def test_a_cached_log_is_named_after_the_file_asked_for(tmp_path: Path):
    """An upload parses a temp file, then renames it; the key survives that."""
    path = _session(tmp_path)
    bundle.write(_log({"RPM": [(0, 1.0)]}, file_name="whatever-it-was-called.xrk"),
                 parse_cache.bundle_path(path))

    assert parse_xrk(path).file_name == str(path)


def test_changing_the_file_drops_the_cached_parse(tmp_path: Path):
    path = _session(tmp_path)
    bundle.write(_log({"RPM": [(0, 1.0)]}), parse_cache.bundle_path(path))
    assert parse_cache.load(path) is not None

    path.write_bytes(b"y" * 4096)

    assert parse_cache.load(path) is None


def test_a_new_parser_revision_does_not_reuse_the_old_parse(monkeypatch: pytest.MonkeyPatch, tmp_path: Path):
    path = _session(tmp_path)
    bundle.write(_log({"RPM": [(0, 1.0)]}), parse_cache.bundle_path(path))
    assert parse_cache.load(path) is not None

    monkeypatch.setattr(parse_cache, "_parse_revision", lambda: "a-newer-libxrk")

    assert parse_cache.load(path) is None


def test_a_damaged_bundle_is_discarded(tmp_path: Path):
    path = _session(tmp_path)
    dest = parse_cache.bundle_path(path)
    bundle.write(_log({"RPM": [(0, 1.0)]}), dest)
    dest.write_bytes(dest.read_bytes()[: dest.stat().st_size // 2])

    assert parse_cache.load(path) is None
    assert not dest.exists(), "a bundle that cannot be read is removed, not rejected forever"


def test_a_missing_file_still_reaches_the_parser(tmp_path: Path):
    with pytest.raises(ParseError):
        parse_xrk(tmp_path / "never-written.xrk")


def test_the_sweep_clears_part_written_bundles(tmp_path: Path):
    half = parse_cache.CACHE_DIR / f"abc.qsarrow{bundle.PARTIAL_SUFFIX}"
    half.parent.mkdir(parents=True, exist_ok=True)
    half.write_bytes(b"half a bundle")

    parse_cache.sweep()

    assert not half.exists()


def test_the_cache_stays_within_its_budget(monkeypatch: pytest.MonkeyPatch, tmp_path: Path):
    log = _log({"RPM": [(t, float(t)) for t in range(256)]})
    newest = None
    for i in range(3):
        newest = parse_cache.bundle_path(_session(tmp_path / f"s{i}", bytes([i]) * 2048))
        bundle.write(log, newest)
        monkeypatch.setattr(parse_cache, "MAX_CACHE_BYTES", newest.stat().st_size + 1)
        parse_cache.sweep(keep=newest)

    assert newest.exists()
    assert len(list(parse_cache.CACHE_DIR.glob("*.qsarrow"))) == 1


def test_a_log_the_cache_cannot_hold_still_comes_back(monkeypatch: pytest.MonkeyPatch, tmp_path: Path):
    """Metadata JSON cannot carry: the child hands the log over the pipe instead."""
    log = _log({"RPM": [(0, 1.0)]}, metadata={"Vehicle": object()})
    monkeypatch.setattr("parsers.libxrk_parse", lambda _p: log)

    assert libxrk_parse_to_bundle(_session(tmp_path), tmp_path / "b.qsarrow") is log


def test_an_empty_parse_is_not_cached(monkeypatch: pytest.MonkeyPatch, tmp_path: Path):
    """libxrk reads bytes that are not a session as an empty log, which the
    upload then rejects: a bundle for it would outlive the file it came from."""
    log = _log({})
    monkeypatch.setattr("parsers.libxrk_parse", lambda _p: log)
    dest = tmp_path / "b.qsarrow"

    assert libxrk_parse_to_bundle(_session(tmp_path), dest) is log
    assert not dest.exists()


@pytest.mark.libxrk
def test_a_real_session_survives_the_bundle(tmp_path: Path):
    xrk = fixture_xrk()
    if xrk is None:
        pytest.skip("No .xrk/.xrz in tests/fixtures")
    from parsers import libxrk_parse

    in_process = libxrk_parse(xrk)
    dest = tmp_path / "real.qsarrow"
    bundle.write(in_process, dest)

    _assert_same_log(bundle.read(dest), in_process)
