"""Every point where a file lands records its SHA-256, and a changed file resets sync identity."""

import hashlib

import pytest
from fastapi.testclient import TestClient

from conftest import FakePullHub
from main import app
from services import session_store

client = TestClient(app)


def sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def upload(c, data=b"bytes-one", name="run1.xrk"):
    return c.post("/api/upload", files={"file": (name, data, "application/octet-stream")})


def only_row():
    [row] = session_store.list_sessions()
    return row


def test_upload_records_sha256(client_with_synthetic_log):
    upload(client_with_synthetic_log, b"hello world")
    assert only_row()["sha256"] == sha(b"hello world")


def test_upload_hash_covers_the_whole_file_not_the_last_chunk(client_with_synthetic_log, monkeypatch):
    monkeypatch.setattr("routes.analysis._UPLOAD_CHUNK_BYTES", 4)
    data = bytes(range(200))
    upload(client_with_synthetic_log, data)
    assert only_row()["sha256"] == sha(data)


def test_reupload_of_same_bytes_keeps_sync_keys(client_with_synthetic_log):
    upload(client_with_synthetic_log)
    row = only_row()
    session_store.update_session(row["id"], remote_rev=7, upload_requested=False)
    session_store.update_session(row["id"], notes="mine")
    upload(client_with_synthetic_log)
    again = only_row()
    assert (again["remote_rev"], again["dirty"], again["sha256"]) == (7, ["notes"], sha(b"bytes-one"))


def test_reupload_of_different_bytes_resets_sync_keys(client_with_synthetic_log):
    """The row would otherwise PATCH a server session whose bytes it no longer has."""
    upload(client_with_synthetic_log)
    row = only_row()
    session_store.update_session(row["id"], remote_rev=7, upload_requested=True, pending_delete=True)
    session_store.update_session(row["id"], notes="mine")
    upload(client_with_synthetic_log, b"other bytes")
    again = only_row()
    assert again["sha256"] == sha(b"other bytes")
    assert (again["remote_rev"], again["dirty"], again["upload_requested"], again["pending_delete"]) == (
        None, [], False, False)


def test_reupload_onto_a_row_without_a_hash_just_fills_it(client_with_synthetic_log):
    upload(client_with_synthetic_log)
    row = only_row()
    session_store.update_session(row["id"], sha256=None, remote_rev=4)
    upload(client_with_synthetic_log)
    again = only_row()
    assert again["sha256"] == sha(b"bytes-one") and again["remote_rev"] == 4


# ─── Logger pulls ────────────────────────────────────────────────────────────


@pytest.fixture
def pull_env(monkeypatch, fake_keepalive):
    monkeypatch.setattr(
        "routes.sessions.aim_connector.discover_device",
        lambda: {"ip": "10.0.0.1", "ssid": "AiM-TEST", "device_name": ""},
    )
    monkeypatch.setattr("services.aim_pull_indexer.parse_file", lambda *a, **k: object())
    monkeypatch.setattr(
        "services.aim_pull_indexer.extract_session_info",
        lambda log, filename: {"metadata": {"venue": "Lime Rock", "driver": "Dev", "vehicle": "CT17"},
                               "durationMs": 61000, "lapCount": 2},
    )
    monkeypatch.setattr("services.aim_pull_indexer.gps_preview.warm_from_log", lambda *a, **k: None)

    def use(data: bytes):
        hub = FakePullHub([{"filename": "a_0001.xrz", "size": len(data), "date": "", "hour": ""}],
                          primary_bytes=data)
        monkeypatch.setattr("routes.sessions.get_aim_primary_hub", lambda: hub)

    return use


def test_pull_records_sha256(pull_env):
    pull_env(b"p" * 500)
    assert client.post("/api/aim/pull", json={"filenames": ["a_0001.xrz"]}).json()["downloaded"] == ["a_0001.xrz"]
    assert only_row()["sha256"] == sha(b"p" * 500)


def test_indexer_writes_are_not_user_edits(pull_env):
    pull_env(b"p" * 500)
    client.post("/api/aim/pull", json={"filenames": ["a_0001.xrz"]})
    row = only_row()
    assert row["dirty"] == [] and row["track_name"] == "Lime Rock"
    assert row["index_status"] == "ok"


def test_pulled_file_landing_on_an_existing_row_with_different_bytes_resets_sync_keys(pull_env):
    """The fake hub writes over the existing file; the row is a different session now."""
    pull_env(b"p" * 500)
    client.post("/api/aim/pull", json={"filenames": ["a_0001.xrz"]})
    row = only_row()
    session_store.update_session(row["id"], remote_rev=5, upload_requested=True)
    pull_env(b"q" * 600)
    client.post("/api/aim/pull", json={"filenames": ["a_0001.xrz"]})
    again = only_row()
    assert again["id"] == row["id"] and again["sha256"] == sha(b"q" * 600)
    assert (again["remote_rev"], again["upload_requested"]) == (None, False)


def test_rename_marks_filename_dirty(client_with_synthetic_log):
    upload(client_with_synthetic_log)
    row = only_row()
    client_with_synthetic_log.post(f"/api/sessions/{row['id']}/rename", json={"filename": "Heat 2"})
    assert "filename" in only_row()["dirty"]


def test_list_includes_sync_state(client_with_synthetic_log):
    upload(client_with_synthetic_log)
    assert client_with_synthetic_log.get("/api/sessions").json()[0]["sync_state"] == "local_only"
    row = only_row()
    session_store.update_session(row["id"], upload_requested=True)
    assert client_with_synthetic_log.get("/api/sessions").json()[0]["sync_state"] == "queued"
    session_store.update_session(row["id"], remote_rev=2)
    assert client_with_synthetic_log.get("/api/sessions").json()[0]["sync_state"] == "synced"
    session_store.update_session(row["id"], notes="x")
    assert client_with_synthetic_log.get("/api/sessions").json()[0]["sync_state"] == "edited"
