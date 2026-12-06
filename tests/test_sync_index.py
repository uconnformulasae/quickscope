import json

import pytest

from services import session_store
from services.sync_index import derive_sync_state


def row(**over):
    base = dict(sha256="a" * 64, remote_rev=None, dirty=[], upload_requested=False, pending_delete=False)
    base.update(over)
    return base


@pytest.mark.parametrize("entry,has_file,expected", [
    (row(), True, "local_only"),
    (row(upload_requested=True), True, "queued"),
    (row(remote_rev=3), True, "synced"),
    (row(remote_rev=3, dirty=["notes"]), True, "edited"),
    (row(remote_rev=3), False, "on_server"),
    (row(remote_rev=3, dirty=["notes"]), False, "on_server"),
    (row(), False, "missing"),
    (row(remote_rev=3, pending_delete=True), True, "deleting"),
    (row(remote_rev=3, pending_delete=True), False, "deleting"),
    (row(upload_requested=True), False, "missing"),
])
def test_derive_sync_state(entry, has_file, expected):
    assert derive_sync_state(entry, has_file) == expected


def test_derive_sync_state_tolerates_rows_without_sync_keys():
    assert derive_sync_state({"filename": "old.xrk"}, True) == "local_only"
    assert derive_sync_state({"filename": "old.xrk"}, False) == "missing"


# ─── sync keys in the index ──────────────────────────────────────────────────


def test_new_entries_have_sync_keys_with_defaults():
    e = session_store.add_session("a.xrk", source="manual_upload")
    assert (e["sha256"], e["remote_rev"], e["dirty"], e["upload_requested"], e["pending_delete"], e["notes"]) == (
        None, None, [], False, False, "")


def test_old_entries_gain_keys_on_read():
    session_store.SESSIONS_FILE.write_text(json.dumps([
        {"id": "x", "filename": "old.xrk", "aim_session_id": "old", "source": "manual_upload",
         "created_at": "t", "updated_at": "t"},
    ]))
    got = session_store.get_session("x")
    assert got["sha256"] is None and got["dirty"] == [] and got["notes"] == ""
    assert session_store.list_sessions()[0]["remote_rev"] is None


def test_dirty_lists_are_not_shared_between_entries():
    a = session_store.add_session("a.xrk", source="manual_upload")
    b = session_store.add_session("b.xrk", source="manual_upload")
    session_store.update_session(a["id"], notes="x")
    assert session_store.get_session(b["id"])["dirty"] == []


def test_update_marks_changed_synced_field_dirty_once():
    e = session_store.add_session("a.xrk", source="manual_upload", track_name="Lot")
    session_store.update_session(e["id"], track_name="Pitt")
    session_store.update_session(e["id"], track_name="Pitt Race")
    assert session_store.get_session(e["id"])["dirty"] == ["track_name"]


def test_update_same_value_is_not_dirty():
    e = session_store.add_session("a.xrk", source="manual_upload", track_name="Lot")
    session_store.update_session(e["id"], track_name="Lot")
    assert session_store.get_session(e["id"])["dirty"] == []


def test_update_non_synced_field_is_not_dirty():
    e = session_store.add_session("a.xrk", source="aim_device", index_status="pending")
    session_store.update_session(e["id"], index_status="ok", local_path="/x/a.xrk", aim_session_id="renamed")
    assert session_store.get_session(e["id"])["dirty"] == []


def test_from_server_update_never_marks_dirty():
    e = session_store.add_session("a.xrk", source="manual_upload")
    session_store.update_session(e["id"], from_server=True, notes="theirs", driver_name="Sam")
    got = session_store.get_session(e["id"])
    assert got["dirty"] == [] and got["notes"] == "theirs" and got["driver_name"] == "Sam"


def test_several_synced_fields_in_one_update_are_all_marked():
    e = session_store.add_session("a.xrk", source="manual_upload")
    session_store.update_session(e["id"], driver_name="Pat", lap_count=3, duration_s=61.0)
    assert sorted(session_store.get_session(e["id"])["dirty"]) == ["driver_name", "duration_s", "lap_count"]


def test_migrate_legacy_entries_keeps_new_keys_and_still_drops_remote_id_and_sync_status():
    f = session_store.session_file_path("kept.xrk")
    f.write_bytes(b"x")
    session_store.SESSIONS_FILE.write_text(json.dumps([
        {"id": "k", "filename": "kept.xrk", "local_path": str(f), "aim_session_id": "kept", "source": "railway", "created_at": "t",
         "updated_at": "t", "sync_status": "synced", "remote_id": 3,
         "sha256": "b" * 64, "remote_rev": 9, "dirty": ["notes"], "upload_requested": True, "pending_delete": False},
    ]))
    assert session_store.migrate_legacy_entries() == {"pruned": 0, "cleaned": 1}
    got = session_store.get_session("k")
    assert "sync_status" not in got and "remote_id" not in got
    assert (got["sha256"], got["remote_rev"], got["dirty"], got["upload_requested"]) == ("b" * 64, 9, ["notes"], True)
