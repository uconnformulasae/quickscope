"""Two laptops and the real server (Postgres + an S3 stand-in), end to end.

Skipped unless the server's virtualenv exists and Postgres from ``server/compose.dev.yml``
is running. The server runs in its own process from ``server/.venv``, so the laptop
environment needs none of its dependencies.
"""

from __future__ import annotations

import contextlib
import os
import socket
import subprocess
import sys
import time
from pathlib import Path

import httpx
import pytest

from services import session_store, sync_loop, sync_state
from services.sync_client import SyncClient
from services.sync_index import derive_sync_state

REPO = Path(__file__).resolve().parents[1]
SERVER_PY = REPO / "server" / ".venv" / ("Scripts/python.exe" if sys.platform == "win32" else "bin/python")
DB_URL = os.environ.get("QS_TEST_DATABASE_URL", "postgresql+psycopg://postgres:pw@localhost:55433/qs_test")


def _postgres_up() -> bool:
    try:
        with socket.create_connection(("127.0.0.1", 55433), timeout=1):
            return True
    except OSError:
        return False


pytestmark = pytest.mark.skipif(
    not SERVER_PY.exists() or not _postgres_up(),
    reason="needs server/.venv and Postgres from server/compose.dev.yml (see server/README.md)",
)


def _free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


@pytest.fixture(scope="module")
def server_url():
    port = _free_port()
    env = {**os.environ, "QS_TEST_DATABASE_URL": DB_URL}
    proc = subprocess.Popen(
        [str(SERVER_PY), "-m", "uvicorn", "integration_app:app", "--app-dir", str(REPO / "server" / "tests"),
         "--host", "127.0.0.1", "--port", str(port), "--log-level", "warning"],
        env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
    )
    url = f"http://127.0.0.1:{port}"
    deadline = time.time() + 30
    while time.time() < deadline:
        try:
            if httpx.get(f"{url}/v1/meta", timeout=1).status_code == 200:
                break
        except httpx.HTTPError:
            time.sleep(0.2)
    else:
        proc.kill()
        raise RuntimeError("the test server did not start:\n" + (proc.stdout.read() or b"").decode())
    yield url
    proc.terminate()
    proc.wait(10)


def make_admin(login: str) -> None:
    subprocess.run([str(SERVER_PY), "-m", "quickscope_server.admin", "set-role", login, "admin"],
                   env={**os.environ, "DATABASE_URL": DB_URL}, check=True, capture_output=True)


def client_for(url: str, login: str) -> SyncClient:
    service = "http://localhost:51234/api/sync/cas/callback?state=" + "a" * 43
    token = SyncClient(url, None).cas_sign_in(f"ST-{login}", service)["api_token"]
    return SyncClient(url, token)


@pytest.fixture
def laptops(tmp_path, monkeypatch):
    """A way to 'be' one laptop or another: each has its own data folder and sync state."""
    homes = {}

    @contextlib.contextmanager
    def be(name: str):
        home = homes.setdefault(name, tmp_path / name)
        (home / "sessions").mkdir(parents=True, exist_ok=True)
        with monkeypatch.context() as m:
            m.setattr(session_store, "DATA_DIR", home)
            m.setattr(session_store, "SESSIONS_FILE", home / "sessions.json")
            m.setattr(session_store, "SESSIONS_DIR", home / "sessions")
            m.setattr(sync_state, "DATA_DIR", home)
            m.setattr(sync_state, "STATE_FILE", home / "sync_state.json")
            yield home

    return be


def add_local(name: str, data: bytes, **fields) -> dict:
    import hashlib

    path = session_store.session_file_path(name)
    path.write_bytes(data)
    entry = session_store.add_session(name, source="manual_upload", local_path=str(path),
                                      sha256=hashlib.sha256(data).hexdigest(),
                                      **{"event_type": "Testing", "track_name": "Lot", "driver_name": "Pat", **fields})
    return entry


def state_of(entry):
    return derive_sync_state(entry, session_store.resolve_session_path(entry) is not None)


def test_a_requested_upload_reaches_the_second_laptop_as_on_server(server_url, laptops):
    pat = client_for(server_url, "pat")
    sam = client_for(server_url, "sam")
    with laptops("a"):
        entry = add_local("endurance.xrk", b"endurance bytes", track_name="Lime Rock", driver_name="Pat")
        session_store.update_session(entry["id"], upload_requested=True)
        result = sync_loop.run_pass(pat)
        assert result.uploaded == 1 and result.stopped is None
        assert state_of(session_store.get_session(entry["id"])) == "synced"
    with laptops("b"):
        assert sync_loop.run_pass(sam).pulled >= 1
        [row] = [r for r in session_store.list_sessions() if r["sha256"] == entry["sha256"]]
        assert (row["filename"], row["track_name"], row["driver_name"]) == ("endurance.xrk", "Lime Rock", "Pat")
        assert row["local_path"] is None and state_of(row) == "on_server"


def test_an_edit_on_one_laptop_reaches_the_other(server_url, laptops):
    pat = client_for(server_url, "pat")
    sam = client_for(server_url, "sam")
    with laptops("a"):
        entry = add_local("edit-me.xrk", b"edit me")
        session_store.update_session(entry["id"], upload_requested=True)
        sync_loop.run_pass(pat)
    with laptops("b"):
        sync_loop.run_pass(sam)
    with laptops("a"):
        session_store.update_session(entry["id"], notes="wet and slow", driver_name="Pat")
        assert sync_loop.run_pass(pat).patched == 1
    with laptops("b"):
        sync_loop.run_pass(sam)
        [row] = [r for r in session_store.list_sessions() if r["sha256"] == entry["sha256"]]
        assert (row["notes"], row["driver_name"]) == ("wet and slow", "Pat")
    with laptops("a"):
        assert session_store.get_session(entry["id"])["dirty"] == []


def test_a_team_delete_leaves_local_copies_and_a_restore_relinks_them(server_url, laptops):
    make_admin("ada")
    ada = client_for(server_url, "ada")
    sam = client_for(server_url, "sam")
    with laptops("a"):
        entry = add_local("shared.xrk", b"shared bytes")
        session_store.update_session(entry["id"], upload_requested=True)
        sync_loop.run_pass(ada)
    with laptops("b"):
        add_local("shared.xrk", b"shared bytes")      # sam has the same file already
        sync_loop.run_pass(sam)
        [mine] = [r for r in session_store.list_sessions() if r["sha256"] == entry["sha256"]]
        assert state_of(mine) == "synced"
    with laptops("a"):
        session_store.update_session(entry["id"], pending_delete=True)
        assert sync_loop.run_pass(ada).deleted == 1
        assert state_of(session_store.get_session(entry["id"])) == "local_only"
        assert session_store.session_file_path("shared.xrk").read_bytes() == b"shared bytes"
    with laptops("b"):
        sync_loop.run_pass(sam)
        [mine] = [r for r in session_store.list_sessions() if r["sha256"] == entry["sha256"]]
        assert state_of(mine) == "local_only"
        assert session_store.session_file_path("shared.xrk").read_bytes() == b"shared bytes"   # kept
    [gone] = [r for r in ada.deleted_sessions() if r["sha256"] == entry["sha256"]]
    assert gone["restorable"] is True
    ada.restore_session(entry["sha256"])
    assert all(r["sha256"] != entry["sha256"] for r in ada.deleted_sessions())
    with laptops("b"):
        sync_loop.run_pass(sam)
        [again] = [r for r in session_store.list_sessions() if r["sha256"] == entry["sha256"]]
        assert again["id"] == mine["id"] and state_of(again) == "synced"


def test_a_member_cannot_delete_for_the_team(server_url, laptops):
    pat = client_for(server_url, "pat")
    with laptops("a"):
        entry = add_local("keep.xrk", b"keep me")
        session_store.update_session(entry["id"], upload_requested=True)
        sync_loop.run_pass(pat)
        session_store.update_session(entry["id"], pending_delete=True)
        result = sync_loop.run_pass(pat)
        assert result.deleted == 0
        row = session_store.get_session(entry["id"])
        assert row["pending_delete"] is False and state_of(row) == "synced"
        assert any("permission" in n for n in sync_state.load()["notices"])


def test_an_unrequested_session_never_leaves_the_laptop(server_url, laptops):
    pat = client_for(server_url, "pat")
    sam = client_for(server_url, "sam")
    with laptops("a"):
        entry = add_local("private.xrk", b"keep this private")
        assert sync_loop.run_pass(pat).uploaded == 0
        assert state_of(session_store.get_session(entry["id"])) == "local_only"
    with laptops("b"):
        sync_loop.run_pass(sam)
        assert all(r["sha256"] != entry["sha256"] for r in session_store.list_sessions())


def test_the_download_link_serves_the_uploaded_bytes(server_url, laptops):
    pat = client_for(server_url, "pat")
    with laptops("a"):
        entry = add_local("dl.xrk", b"download these bytes")
        session_store.update_session(entry["id"], upload_requested=True)
        sync_loop.run_pass(pat)
    assert httpx.get(pat.blob_url(entry["sha256"])).content == b"download these bytes"


def test_a_revoked_token_stops_the_pass_without_losing_the_queue(server_url, laptops):
    bad = SyncClient(server_url, "not-a-real-token")
    with laptops("a"):
        entry = add_local("queued.xrk", b"queued bytes")
        session_store.update_session(entry["id"], upload_requested=True)
        assert sync_loop.run_pass(bad).stopped == "unauthorized"
        assert session_store.get_session(entry["id"])["upload_requested"] is True
