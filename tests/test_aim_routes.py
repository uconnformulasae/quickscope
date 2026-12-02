"""AiM device routes: session list, pull, and the pull log."""

from __future__ import annotations

import asyncio
import threading
import time

import pytest

from conftest import FakePullHub
from routes import sessions as sessions_route
from services import aim_device_cache, aim_pull_indexer, aim_pull_log, session_store


def test_aim_status_reports_a_vanished_logger_as_disconnected(api_client, monkeypatch):
    """Status re-probes instead of trusting the remembered logger."""
    aim_device_cache.record_from_parsed({"ip": "10.0.0.5", "model": "EVO5"})
    monkeypatch.setattr("routes.sessions.aim_connector.discover_device", lambda: None)

    res = api_client.get("/api/aim/status")

    assert res.status_code == 200
    assert res.json() == {"connected": False, "device": None}


def test_aim_sessions_succeeds_without_udp_probe(api_client, monkeypatch: pytest.MonkeyPatch):
    """TCP list should work even when UDP discovery would fail."""
    monkeypatch.setattr(
        "routes.sessions.aim_connector.discover_device",
        lambda: None,
    )
    fake_sessions = [
        {
            "filename": "test_session.xrk",
            "size": 1234,
            "date": "01/01/2026",
            "hour": "12:00:00",
            "lap_count": 3,
            "vehicle": "TestCar",
            "device_name": "EVO5",
        }
    ]

    class _FakeHub:
        async def list_sessions(self, host=None):  # noqa: ANN001
            return fake_sessions

    monkeypatch.setattr(
        "routes.sessions.get_aim_primary_hub",
        lambda: _FakeHub(),
    )

    res = api_client.get("/api/aim/sessions")

    assert res.status_code == 200
    body = res.json()
    assert body["ok"] is True
    assert body["sessions"][0]["filename"] == "test_session.xrk"
    assert body["sessions"][0]["already_downloaded"] is False

    log = aim_pull_log.list_recent()
    assert len(log) == 1
    assert log[0]["action"] == "list"
    assert log[0]["status"] == "list_ok"
    assert log[0]["session_count"] == 1


def test_aim_sessions_returns_error_on_connection_failure(api_client, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(
        "routes.sessions.aim_connector.discover_device",
        lambda: None,
    )

    class _FailHub:
        async def list_sessions(self, host=None):  # noqa: ANN001
            raise ConnectionError("Failed to connect to AiM device: timed out")

    monkeypatch.setattr(
        "routes.sessions.get_aim_primary_hub",
        lambda: _FailHub(),
    )

    res = api_client.get("/api/aim/sessions")
    assert res.status_code == 200
    body = res.json()
    assert body["ok"] is False
    assert "Could not connect" in body["error"]

    log = aim_pull_log.list_recent()
    assert log[0]["status"] == "list_failed"


@pytest.mark.parametrize(
    ("exc", "expected"),
    [
        (TimeoutError(), "did not answer in time"),
        (OSError("No route to host"), "Could not connect"),
        (RuntimeError("live handshake must complete before session list"), "Could not connect"),
    ],
)
def test_aim_list_failures_are_reported_not_500(api_client, monkeypatch, exc, expected):
    class _Hub:
        async def list_sessions(self, host=None):  # noqa: ANN001
            raise exc

    monkeypatch.setattr("routes.sessions.aim_connector.discover_device", lambda: None)
    monkeypatch.setattr("routes.sessions.get_aim_primary_hub", lambda: _Hub())

    res = api_client.get("/api/aim/sessions")

    assert res.status_code == 200
    assert res.json()["ok"] is False and expected in res.json()["error"]


def test_aim_list_while_live_says_live_is_active_not_check_wifi(api_client, monkeypatch):
    from services.aim_primary_hub import AimLiveActiveError

    class _Hub:
        async def list_sessions(self, host=None):  # noqa: ANN001
            raise AimLiveActiveError("Cannot list AiM sessions while live view is active.")

    monkeypatch.setattr("routes.sessions.aim_connector.discover_device", lambda: None)
    monkeypatch.setattr("routes.sessions.get_aim_primary_hub", lambda: _Hub())

    error = api_client.get("/api/aim/sessions").json()["error"]

    assert "live view is active" in error and "WiFi" not in error


def test_aim_list_skips_udp_discovery_when_the_device_is_already_known(api_client, monkeypatch):
    from services import aim_device_cache

    class _Hub:
        primary_connected = True

        async def list_sessions(self, host=None):  # noqa: ANN001
            self.host = host
            return []

    hub = _Hub()
    probes = []
    monkeypatch.setattr("routes.sessions.aim_connector.discover_device", lambda: probes.append(1))
    monkeypatch.setattr("routes.sessions.get_aim_primary_hub", lambda: hub)
    aim_device_cache.record_from_parsed({"ip": "10.0.0.7", "model": "EVO5"})
    assert api_client.get("/api/aim/sessions").json()["ok"] is True
    assert api_client.get("/api/aim/status").json()["device"]["ip"] == "10.0.0.7"

    assert probes == [] and hub.host == "10.0.0.7"


def test_aim_pull_downloads_indexes_and_logs(
    api_client, monkeypatch: pytest.MonkeyPatch, fake_keepalive
):
    monkeypatch.setattr(
        "routes.sessions.aim_connector.discover_device",
        lambda: {"ip": "10.0.0.1", "ssid": "AiM-TEST", "device_name": ""},
    )
    monkeypatch.setattr(
        "routes.sessions.get_aim_primary_hub",
        lambda: FakePullHub(),
    )

    def _fake_parse(path, *_args, **_kwargs):
        class _Log:
            metadata = {"Vehicle": "V", "Driver": "D", "Log Date": "", "Log Time": "", "Venue": ""}
            channels = {}
            laps = None

        return _Log()

    monkeypatch.setattr("services.aim_pull_indexer.parse_file", _fake_parse)
    monkeypatch.setattr(
        "services.aim_pull_indexer.extract_session_info",
        lambda log: {
            "metadata": {},
            "durationMs": 0,
            "lapCount": 0,
        },
    )

    res = api_client.post(
        "/api/aim/pull",
        json={"filenames": ["pull_test.xrk"]},
    )

    assert res.status_code == 200
    body = res.json()
    assert body["ok"] is True
    assert body["downloaded"] == ["pull_test.xrk"]
    assert body["results"][0]["bytes"] == 500
    assert "railway_queued" not in body["results"][0]
    stored = session_store.list_sessions()
    assert [s["filename"] for s in stored] == ["pull_test.xrk"]
    assert stored[0]["source"] == "aim_device"
    assert "sync_status" not in stored[0] and "remote_id" not in stored[0]
    # The pull returns before indexing; the indexer then marks the session.
    assert body["results"][0]["index_status"] == "pending"
    assert stored[0]["index_status"] == "ok"

    log = aim_pull_log.list_recent()
    assert log[0]["action"] == "pull"
    assert log[0]["status"] == "ok"
    assert "railway_queued" not in log[0]

    progress = api_client.get("/api/aim/pull/progress").json()
    assert progress["active"] is False
    assert progress["indexing"] == {"pull_test.xrk": "ok"}


def test_aim_pull_records_parse_failure_without_failing_the_download(
    api_client, monkeypatch: pytest.MonkeyPatch
):
    monkeypatch.setattr(
        "routes.sessions.aim_connector.discover_device",
        lambda: {"ip": "10.0.0.1", "ssid": "AiM-TEST", "device_name": ""},
    )
    monkeypatch.setattr("routes.sessions.get_aim_primary_hub", lambda: FakePullHub())

    def _broken_parse(path, *_args, **_kwargs):
        raise ValueError("corrupt xrk")

    monkeypatch.setattr("services.aim_pull_indexer.parse_file", _broken_parse)

    res = api_client.post("/api/aim/pull", json={"filenames": ["bad.xrk"]})

    assert res.status_code == 200
    assert res.json()["downloaded"] == ["bad.xrk"]
    (stored,) = session_store.list_sessions()
    assert stored["index_status"] == "failed"
    assert aim_pull_log.list_recent()[0]["status"] == "parse_failed"


def test_a_pulled_file_stored_under_a_suffix_is_its_own_session(isolated_data_dir):
    # Arrange: a manual upload already owns the logger's file name.
    sessions_dir = isolated_data_dir / "sessions"
    sessions_dir.mkdir(parents=True, exist_ok=True)
    (sessions_dir / "a_0001.xrz").write_bytes(b"manual")
    manual = session_store.add_session(
        "a_0001.xrz", source="manual_upload", local_path=str(sessions_dir / "a_0001.xrz"),
        track_name="Home Track",
    )
    pulled = sessions_dir / "a_0001_2.xrz"
    pulled.write_bytes(b"x" * 500)
    batch = sessions_route._PullBatch("10.0.0.1")

    # Act
    batch.complete("a_0001.xrz", pulled, 0.1, {"size": 500})
    aim_pull_indexer.wait_idle(5)

    # Assert: the upload is untouched and the pull is a second entry; the
    # response still names the file the way the logger (and the picker) does.
    by_name = {s["filename"]: s for s in session_store.list_sessions()}
    assert set(by_name) == {"a_0001.xrz", "a_0001_2.xrz"}
    assert by_name["a_0001.xrz"]["id"] == manual["id"]
    assert by_name["a_0001.xrz"]["source"] == "manual_upload"
    assert by_name["a_0001.xrz"]["track_name"] == "Home Track"
    assert by_name["a_0001_2.xrz"]["source"] == "aim_device"
    assert batch.downloaded == ["a_0001.xrz"]
    assert batch.results[0]["session_id"] == by_name["a_0001_2.xrz"]["id"]


def test_a_second_pull_waits_instead_of_resetting_the_first_pulls_progress(api_client, monkeypatch):
    class _BlockingHub(FakePullHub):
        """Holds the first pull mid-file until the test releases it."""

        def __init__(self):
            super().__init__([{"filename": n, "size": 500} for n in ("a.xrz", "b.xrz")])
            self.mid_file = threading.Event()
            self.release = threading.Event()

        async def download_sessions(self, filenames, dest_dir_for, **kwargs):
            if not self.release.is_set():
                kwargs["on_file_start"](1, filenames[0], 500)
                kwargs["on_progress"](250, 500)
                self.mid_file.set()
                while not self.release.is_set():
                    await asyncio.sleep(0.01)
            return await super().download_sessions(filenames, dest_dir_for, **kwargs)

    hub = _BlockingHub()
    second_pull_found_device = threading.Event()
    discoveries = []

    def discover():
        discoveries.append(1)
        if len(discoveries) == 2:
            second_pull_found_device.set()
        return {"ip": "10.0.0.1", "ssid": "AiM-TEST", "device_name": ""}

    monkeypatch.setattr("routes.sessions.aim_connector.discover_device", discover)
    monkeypatch.setattr("routes.sessions.get_aim_primary_hub", lambda: hub)
    responses = {}

    def pull(name):
        responses[name] = api_client.post("/api/aim/pull", json={"filenames": [name]})

    first = threading.Thread(target=pull, args=("a.xrz",))
    first.start()
    assert hub.mid_file.wait(5)
    second = threading.Thread(target=pull, args=("b.xrz",))
    second.start()
    assert second_pull_found_device.wait(5)
    time.sleep(0.1)  # the second pull's next step is the pull lock

    progress = api_client.get("/api/aim/pull/progress").json()
    hub.release.set()
    first.join(5)
    second.join(5)

    assert (progress["file_index"], progress["filename"], progress["bytes_received"]) == (1, "a.xrz", 250)
    assert [c for c in hub.calls if c.startswith("primary_download")] == [
        "primary_download:a.xrz",
        "primary_download:b.xrz",
    ]
    assert [responses[n].json()["downloaded"] for n in ("a.xrz", "b.xrz")] == [["a.xrz"], ["b.xrz"]]


def test_aim_pull_progress_endpoint_idle(api_client):
    res = api_client.get("/api/aim/pull/progress")
    assert res.status_code == 200
    body = res.json()
    assert body["active"] is False


def test_aim_pull_log_endpoint(api_client):
    aim_pull_log.record(
        action="pull",
        status="ok",
        device_ip="10.0.0.1",
        filename="sample.xrk",
        size=100,
        duration_s=1.5,
        session_id="abc-123",
    )

    res = api_client.get("/api/aim/pull/log")
    assert res.status_code == 200
    entries = res.json()["entries"]
    assert len(entries) == 1
    assert entries[0]["filename"] == "sample.xrk"
    assert "railway_queued" not in entries[0]
