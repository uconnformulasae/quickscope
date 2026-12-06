"""DELETE /api/sessions/{id} is "remove from this laptop": low stakes, local only."""

from pathlib import Path

from fastapi.testclient import TestClient

from fake_sync_server import sha
from main import app
from services import session_store

client = TestClient(app)


def uploaded(c, data=b"local bytes", name="run.xrk"):
    sid = c.post("/api/upload", files={"file": (name, data, "application/octet-stream")}).json()["sessionId"]
    return session_store.get_session(sid)


def test_remove_from_laptop_keeps_the_row_for_a_session_on_the_server(client_with_synthetic_log):
    c = client_with_synthetic_log
    row = uploaded(c)
    session_store.update_session(row["id"], from_server=True, remote_rev=4, upload_requested=False)
    path = Path(session_store.get_session(row["id"])["local_path"])
    assert path.exists()
    assert c.delete(f"/api/sessions/{row['id']}").json() == {"ok": True}
    assert not path.exists()
    kept = session_store.get_session(row["id"])
    assert kept is not None and kept["remote_rev"] == 4 and kept["local_path"] is None
    listed = c.get("/api/sessions").json()[0]
    assert listed["sync_state"] == "on_server" and listed["id"] == row["id"]


def test_remove_from_laptop_deletes_an_unsynced_row_outright(client_with_synthetic_log):
    c = client_with_synthetic_log
    row = uploaded(c)
    path = Path(row["local_path"])
    assert c.delete(f"/api/sessions/{row['id']}").json() == {"ok": True}
    assert not path.exists() and session_store.get_session(row["id"]) is None


def test_remove_from_laptop_never_marks_the_session_for_a_team_delete(client_with_synthetic_log):
    c = client_with_synthetic_log
    row = uploaded(c)
    session_store.update_session(row["id"], from_server=True, remote_rev=4)
    c.delete(f"/api/sessions/{row['id']}")
    assert session_store.get_session(row["id"])["pending_delete"] is False


def test_remove_from_laptop_keeps_unsent_edits_of_a_synced_session(client_with_synthetic_log):
    c = client_with_synthetic_log
    row = uploaded(c)
    session_store.update_session(row["id"], from_server=True, remote_rev=4)
    session_store.update_session(row["id"], notes="not pushed yet")
    c.delete(f"/api/sessions/{row['id']}")
    kept = session_store.get_session(row["id"])
    assert kept["dirty"] == ["notes"] and kept["notes"] == "not pushed yet"


def test_a_removed_session_can_be_opened_again_only_by_downloading(client_with_synthetic_log):
    c = client_with_synthetic_log
    row = uploaded(c)
    session_store.update_session(row["id"], from_server=True, remote_rev=4)
    c.delete(f"/api/sessions/{row['id']}")
    res = c.post(f"/api/sessions/{row['id']}/load")
    assert res.status_code == 400                          # not signed in, so it explains what to do


def test_remove_from_laptop_drops_the_cached_data_and_active_state(client_with_synthetic_log):
    from services.session_cache import session_cache
    from state import state

    c = client_with_synthetic_log
    row = uploaded(c)
    session_store.update_session(row["id"], from_server=True, remote_rev=4)
    assert state.session_id == row["id"]
    c.delete(f"/api/sessions/{row['id']}")
    assert not state.loaded and session_cache.get(row["id"]) is None


def test_unknown_session_404(client_with_synthetic_log):
    assert client_with_synthetic_log.delete("/api/sessions/nope").status_code == 404
    assert sha(b"x")  # keep the import honest
