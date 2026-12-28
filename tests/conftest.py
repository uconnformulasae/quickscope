"""Shared pytest configuration."""

from __future__ import annotations

import atexit
import os
import shutil
import tempfile
from pathlib import Path
from urllib.parse import urljoin

import pytest
from fastapi.testclient import TestClient

REPO_ROOT = Path(__file__).resolve().parents[1]
FIXTURES_DIR = REPO_ROOT / "tests" / "fixtures"

# The API only answers requests addressed to this machine (see
# backend/origins.py), so the suite's clients must address it as this machine.
LOCAL_BASE_URL = "http://127.0.0.1:8000"
_WS_LOCAL_BASE_URL = "ws://127.0.0.1:8000"


class LocalTestClient(TestClient):
    """``TestClient`` that addresses the app as this machine, WebSockets too.

    ``TestClient.websocket_connect`` resolves its URL against a hardcoded
    ``ws://testserver`` and ignores ``base_url``, which the API rejects as a
    foreign host.
    """

    def __init__(self, app, **kwargs):
        kwargs.setdefault("base_url", LOCAL_BASE_URL)
        super().__init__(app, **kwargs)

    def websocket_connect(self, url: str, *args, **kwargs):
        return super().websocket_connect(urljoin(_WS_LOCAL_BASE_URL, url), *args, **kwargs)

# Modules read DATA_DIR at import, before any fixture can patch it: the AiM
# live log in particular would land in the developer's real backend/data.
if "QUICKSCOPE_DATA_DIR" not in os.environ:
    _scratch_data_dir = tempfile.mkdtemp(prefix="qs-tests-")
    os.environ["QUICKSCOPE_DATA_DIR"] = _scratch_data_dir
    atexit.register(shutil.rmtree, _scratch_data_dir, ignore_errors=True)


def _tree_state(root: Path) -> dict[Path, tuple[int, int] | None]:
    return {
        p: (p.stat().st_mtime_ns, p.stat().st_size) if p.is_file() else None
        for p in root.rglob("*")
    }


@pytest.fixture(scope="session", autouse=True)
def leaves_default_data_dir_untouched():
    """The suite must never touch the developer's real ``backend/data``."""
    default_data_dir = REPO_ROOT / "backend" / "data"
    before = _tree_state(default_data_dir)
    yield
    after = _tree_state(default_data_dir)
    changed = sorted(str(p) for p in before.keys() | after.keys() if before.get(p) != after.get(p))
    assert not changed, f"tests changed {default_data_dir}: {changed}"


@pytest.fixture(autouse=True)
def isolated_data_dir(tmp_path, monkeypatch):
    """Point every on-disk store at a per-test temp dir.

    Without this, route tests read and write the developer's real
    ``backend/data`` (sessions.json, settings.json, session files).
    """
    from parsers import parse_cache
    from services import (
        aim_download_trace,
        aim_live_trace,
        live_channel_cache,
        live_layout_store,
        session_store,
        settings_store,
    )

    data_dir = tmp_path / "qs_data"
    sessions_dir = data_dir / "sessions"
    sessions_dir.mkdir(parents=True)
    monkeypatch.setattr(session_store, "DATA_DIR", data_dir)
    monkeypatch.setattr(session_store, "SESSIONS_FILE", data_dir / "sessions.json")
    monkeypatch.setattr(session_store, "SESSIONS_DIR", sessions_dir)
    # Per-test too: a cache shared by the suite would let one test's parse
    # answer another's, and the tests that prove the child still works would
    # stop reaching it.
    monkeypatch.setattr(parse_cache, "CACHE_DIR", data_dir / "cache" / "parsed")
    monkeypatch.setattr(settings_store, "DATA_DIR", data_dir)
    monkeypatch.setattr(settings_store, "SETTINGS_FILE", data_dir / "settings.json")
    monkeypatch.setattr(live_layout_store, "DATA_DIR", data_dir)
    monkeypatch.setattr(live_layout_store, "LAYOUTS_FILE", data_dir / "live_layouts.json")
    monkeypatch.setattr(live_channel_cache, "DATA_DIR", data_dir)
    monkeypatch.setattr(live_channel_cache, "CHANNELS_FILE", data_dir / "live_channels.json")
    # Trace logs resolve their dirs from DATA_DIR at import time; keep them out
    # of the real data dir too.
    monkeypatch.setattr(aim_live_trace, "_SESSION_DIR", data_dir / "logs" / "aim_live" / "sessions")
    monkeypatch.setattr(aim_download_trace, "_LOG_DIR", data_dir / "logs" / "aim_download")
    return data_dir


@pytest.fixture(autouse=True)
def _reset_session_state(isolated_data_dir):
    """FastAPI routes share a module-level SessionState; isolate tests."""
    from services import aim_device_cache, aim_pull_log, upload_log
    from services.session_cache import session_cache
    from state import state

    state.clear()
    session_cache.clear()
    # List and pull reuse a remembered logger instead of re-probing; one left
    # behind by another test would stand in for the device under test.
    aim_device_cache.clear_cache_for_tests()
    upload_log.clear()
    aim_pull_log.clear()
    yield
    state.clear()
    session_cache.clear()


@pytest.fixture(autouse=True)
def sync_aim_indexer(request, monkeypatch):
    """Index pulled files inline so route tests can assert on the result.

    Tests marked ``real_aim_indexer`` keep the background worker thread.
    """
    from services import aim_pull_indexer, aim_pull_progress

    def _enqueue_inline(job):
        aim_pull_progress.set_index_status(job.filename, "pending")
        aim_pull_indexer.index_one(job)

    if request.node.get_closest_marker("real_aim_indexer") is None:
        monkeypatch.setattr(aim_pull_indexer, "enqueue", _enqueue_inline)
    aim_pull_progress.clear_indexing()
    yield
    aim_pull_progress.clear_indexing()


class FakeKeepalive:
    """Stands in for ``AimKeepalive`` so tests never open UDP sockets."""

    instances: list["FakeKeepalive"] = []
    fail_start = False

    def __init__(self, host: str, **_kwargs) -> None:
        self.host = host
        self.running = False
        self.stopped = False
        self.bound_port = 50000
        self.sent_count = 3
        self.reply_count = 2
        self.last_reply_age_s = 0.5
        FakeKeepalive.instances.append(self)

    async def start(self) -> None:
        if FakeKeepalive.fail_start:
            raise OSError("address in use")
        self.running = True

    async def stop(self) -> None:
        self.running = False
        self.stopped = True


@pytest.fixture
def fake_keepalive(monkeypatch):
    FakeKeepalive.instances = []
    FakeKeepalive.fail_start = False
    monkeypatch.setattr("routes.sessions.AimKeepalive", FakeKeepalive)
    monkeypatch.setattr("services.aim_live.AimKeepalive", FakeKeepalive)
    return FakeKeepalive


class FakePullHub:
    """Minimal ``AimPrimaryHub`` for ``/api/aim/pull`` route tests.

    ``download_sessions`` mimics the primary-TCP pull: it writes
    ``primary_bytes`` per file, or stops with ``primary_error`` before
    ``fail_primary_at`` (1-based) so the route falls back to the legacy TCP.
    """

    def __init__(
        self,
        sessions=None,
        list_error: Exception | None = None,
        *,
        primary_error: Exception | None = None,
        fail_primary_at: int = 1,
        primary_bytes: bytes = b"x" * 500,
    ) -> None:
        self.sessions = sessions or []
        self.list_error = list_error
        self.primary_error = primary_error
        self.fail_primary_at = fail_primary_at
        self.primary_bytes = primary_bytes
        self.calls: list[str] = []

    async def list_sessions(self, host=None):  # noqa: ANN001
        self.calls.append("list_sessions")
        if self.list_error is not None:
            raise self.list_error
        return self.sessions

    async def download_sessions(
        self,
        filenames,
        dest_dir_for,
        *,
        host=None,
        on_file_start=None,
        on_progress=None,
        on_file_done=None,
    ):  # noqa: ANN001
        from services.aim_primary_hub import PrimaryPullResult

        result = PrimaryPullResult(remaining=list(filenames))
        try:
            self.calls.append("list_sessions")
            if self.list_error is not None:
                raise self.list_error
            result.device_meta_by_file = {s["filename"]: s for s in self.sessions}
            for index, name in enumerate(filenames, start=1):
                if self.primary_error is not None and index >= self.fail_primary_at:
                    raise self.primary_error
                meta = result.device_meta_by_file.get(name, {})
                if on_file_start is not None:
                    on_file_start(index, name, meta.get("size", 0))
                self.calls.append(f"primary_download:{name}")
                path = dest_dir_for(name) / name
                path.write_bytes(self.primary_bytes)
                if on_progress is not None:
                    on_progress(len(self.primary_bytes), len(self.primary_bytes))
                result.remaining.remove(name)
                result.downloaded.append(name)
                if on_file_done is not None:
                    on_file_done(name, path, 0.01, meta)
        except (ConnectionError, TimeoutError, RuntimeError, OSError) as exc:
            result.error = exc
        return result

    async def release_for_download(self) -> None:
        self.calls.append("release_for_download")


def fixture_xrk() -> Path | None:
    """First .xrk/.xrz in tests/fixtures, if present."""
    for pattern in ("*.xrk", "*.xrz"):
        matches = sorted(FIXTURES_DIR.glob(pattern))
        if matches:
            return matches[0]
    return None


# ─── AiM pull captures ───────────────────────────────────────────────────────
#
# The live-view replays use trimmed captures committed under
# docs/protocol/captures. The pull/download replays need full device captures,
# which are not committed (they carry laptop MAC/IP and unrelated WiFi
# traffic); scripts/extract_aim_streams.py keeps just the AiM TCP byte stream
# of each as ``<stem>.server.bin.gz`` / ``<stem>.client.bin.gz``. CI fetches
# those from the ``aim-streams-v1`` release into AIM_STREAMS_DIR when it
# exists. Locally a raw .pcapng in ~/Downloads (or QUICKSCOPE_AIM_CAPTURES)
# works too.

AIM_STREAMS_DIR = FIXTURES_DIR / "aim_streams"


def _capture_roots() -> list[Path]:
    roots = [os.environ.get("QUICKSCOPE_AIM_CAPTURES", ""), AIM_STREAMS_DIR, REPO_ROOT, Path.home() / "Downloads"]
    return [Path(r) for r in roots if r]


def aim_capture_stream(name: str, *, client_to_server: bool = False) -> bytes:
    """Reassembled AiM TCP bytes for capture ``name``; skips the test if unavailable."""
    import gzip

    from extract_aim_streams import capture_stream_from_pcap

    stem = Path(name).stem
    direction = "client" if client_to_server else "server"
    for root in _capture_roots():
        extracted = root / f"{stem}.{direction}.bin.gz"
        if extracted.is_file():
            return gzip.decompress(extracted.read_bytes())
        raw = root / name
        if raw.is_file():
            return capture_stream_from_pcap(raw, client_to_server=client_to_server)
    pytest.skip(f"{name} not present (see docs/CI.md: AiM capture streams)")


# ─── Synthetic telemetry (no .xrk needed) ────────────────────────────────────

# A small circuit around (41.8, -72.2): ~0.002 deg of lat/lon is ~200 m.
_TRACK_CENTER = (41.8000, -72.2000)


def _channel_table(name, timecodes, values, units=""):
    import pyarrow as pa
    from libxrk.base import ChannelMetadata

    meta = ChannelMetadata(units=units, dec_pts=0, interpolate=True, source_type=0)
    schema = pa.schema(
        [
            pa.field("timecodes", pa.int64()),
            pa.field(name, pa.float64(), metadata=meta.to_field_metadata()),
        ]
    )
    return pa.Table.from_arrays(
        [pa.array(timecodes, type=pa.int64()), pa.array(values, type=pa.float64())],
        schema=schema,
    )


def make_log(
    channels: dict[str, tuple[list[int], list[float], str]] | None = None,
    laps: list[tuple[int, int]] | None = None,
    metadata: dict | None = None,
):
    """Build a libxrk ``LogFile`` from ``{name: (timecodes_ms, values, units)}``."""
    import pyarrow as pa
    from libxrk.base import LogFile

    tables = {
        name: _channel_table(name, tcs, vals, units)
        for name, (tcs, vals, units) in (channels or {}).items()
    }
    laps = laps or []
    laps_table = pa.table(
        {
            "num": pa.array(range(len(laps)), type=pa.int32()),
            "start_time": pa.array([a for a, _ in laps], type=pa.int64()),
            "end_time": pa.array([b for _, b in laps], type=pa.int64()),
        }
    )
    return LogFile(
        channels=tables,
        laps=laps_table,
        metadata=metadata
        or {
            "Vehicle": "CT17",
            "Driver": "Test Driver",
            "Venue": "Test Track",
            "Series": "FSAE",
            "Session": "Endurance",
            "Log Date": "10/05/2026",
            "Log Time": "14:30:00",
            "Long Comment": "",
        },
        file_name="synthetic.xrk",
    )


def circuit_samples(n_laps: int = 3, lap_s: int = 30, hz: int = 10):
    """GPS samples driving ``n_laps`` loops of a ~60 m radius circle."""
    import math

    lat0, lon0 = _TRACK_CENTER
    radius_deg = 0.0006
    n = n_laps * lap_s * hz + 1
    ts, lat, lon = [], [], []
    for i in range(n):
        frac = (i / (lap_s * hz)) * 2 * math.pi
        ts.append(int(i * 1000 / hz))
        lat.append(lat0 + radius_deg * math.sin(frac))
        lon.append(lon0 + radius_deg * (1 - math.cos(frac)))
    return ts, lat, lon


@pytest.fixture
def synthetic_log():
    """Three-lap session: RPM@100Hz, Throttle@50Hz, GPS@10Hz, device lap markers."""
    ts_rpm = list(range(0, 90_001, 10))
    rpm = [3000.0 + 2000.0 * ((i // 100) % 2) for i in range(len(ts_rpm))]
    ts_thr = list(range(0, 90_001, 20))
    thr = [float(i % 101) for i in range(len(ts_thr))]
    ts_gps, lat, lon = circuit_samples(3, 30, 10)
    speed = [15.0 + (i % 7) for i in range(len(ts_gps))]
    return make_log(
        {
            "RPM": (ts_rpm, rpm, "rpm"),
            "Throttle_Pos": (ts_thr, thr, "%"),
            "GPS Latitude": (ts_gps, lat, "deg"),
            "GPS Longitude": (ts_gps, lon, "deg"),
            "GPS Speed": (ts_gps, speed, "m/s"),
        },
        laps=[(0, 30_000), (30_000, 60_000), (60_000, 90_000)],
    )


@pytest.fixture
def api_client():
    """TestClient on the real app, startup hooks included, like a real launch."""
    from main import app

    with LocalTestClient(app) as c:
        yield c


@pytest.fixture
def parser_returns(monkeypatch):
    """``parser_returns(log)`` makes every parse of uploaded bytes return ``log``."""

    def _returns(log):
        for target in ("state.parse_file", "routes.analysis.parse_file", "routes.sessions.parse_file"):
            monkeypatch.setattr(target, lambda *a, **k: log)

    return _returns


@pytest.fixture
def client_with_synthetic_log(api_client, parser_returns, synthetic_log):
    """``api_client`` whose parser returns ``synthetic_log`` for any uploaded bytes."""
    parser_returns(synthetic_log)
    return api_client
