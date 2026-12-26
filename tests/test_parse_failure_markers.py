"""A file the parser cannot read is marked failed, so nothing retries it forever."""

from __future__ import annotations

from pathlib import Path

import pytest

from services import aim_pull_indexer, gps_preview, session_store
from services.aim_pull_indexer import IndexJob


def _session_file(name: str = "run1.xrk") -> Path:
    path = session_store.session_file_path(name)
    path.write_bytes(b"not really an xrk")
    return path


def test_a_preview_marks_the_file_before_parsing_it(monkeypatch: pytest.MonkeyPatch):
    """The marker has to land first: a parse that kills the backend writes nothing after."""
    path = _session_file()
    seen: list[bool] = []

    def _parse(*_a, **_k):
        seen.append(gps_preview._disk_cache_path("sid").is_file())
        raise RuntimeError("parser died")

    monkeypatch.setattr(gps_preview, "parse_file", _parse)

    assert gps_preview.compute_preview(path, "sid") is None
    assert seen == [True]


def test_a_preview_that_failed_is_not_parsed_again(monkeypatch: pytest.MonkeyPatch):
    path = _session_file()
    calls: list[Path] = []

    def _parse(p, **_k):
        calls.append(p)
        raise RuntimeError("parser died")

    monkeypatch.setattr(gps_preview, "parse_file", _parse)
    gps_preview.compute_preview(path, "sid")
    gps_preview.compute_preview(path, "sid")

    assert len(calls) == 1


def test_a_pulled_file_is_marked_failed_before_parsing_it(monkeypatch: pytest.MonkeyPatch):
    path = _session_file("pulled.xrk")
    entry = session_store.add_session(
        filename="pulled.xrk", source="aim_device", local_path=str(path), index_status="pending",
    )
    seen: list[str | None] = []

    def _parse(*_a, **_k):
        seen.append(session_store.get_session(entry["id"]).get("index_status"))
        raise RuntimeError("parser died")

    monkeypatch.setattr(aim_pull_indexer, "parse_file", _parse)

    job = IndexJob(
        session_id=entry["id"], filename="pulled.xrk", path=path,
        device_ip="192.168.4.1", size=17, download_s=0.1,
    )
    assert aim_pull_indexer.index_one(job) is False
    assert seen == ["failed"]
    assert session_store.get_session(entry["id"])["index_status"] == "failed"


def test_startup_sweeps_unfinished_upload_files():
    session_store.SESSIONS_DIR.mkdir(parents=True, exist_ok=True)
    leftover = session_store.SESSIONS_DIR / ".upload-deadbeef-run1.xrk"
    leftover.write_bytes(b"half an upload")
    real = session_store.session_file_path("run1.xrk")
    real.write_bytes(b"a session")

    assert session_store.sweep_upload_temp_files() == 1

    assert not leftover.exists()
    assert real.exists()
