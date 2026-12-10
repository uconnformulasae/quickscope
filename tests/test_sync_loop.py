"""The sync loop, against an in-memory fake of the server (see fake_sync_server.py)."""

import pytest

from fake_sync_server import FakeServer, sha
from services import session_store, sync_loop, sync_state
from services.sync_client import SyncUnauthorized, SyncUnreachable
from services.sync_index import derive_sync_state


def local(name="run.xrk", data=b"local bytes", file=True, **flags):
    """A local session with (optionally) its file. Flags are set as the *server* would, so nothing is dirty."""
    path = session_store.session_file_path(name)
    if file:
        path.write_bytes(data)
    entry = session_store.add_session(
        name, source="manual_upload", local_path=str(path) if file else None, sha256=sha(data),
        event_type="Testing", track_name="Lot", driver_name="Pat",
    )
    if flags:
        session_store.update_session(entry["id"], from_server=True, **flags)
    return session_store.get_session(entry["id"])


def row_by_sha(digest):
    return next((r for r in session_store.list_sessions() if r["sha256"] == digest), None)


def state_of(entry):
    return derive_sync_state(entry, session_store.resolve_session_path(entry) is not None)


@pytest.fixture
def server():
    return FakeServer()


# ─── Pull ────────────────────────────────────────────────────────────────────


def test_pull_adds_remote_only_rows(server):
    remote = server.add_remote(b"theirs", filename="theirs.xrk", driver_name="Sam", track_name="Lime Rock",
                               recorded_at="2026-10-09T20:17:51", duration_s=61.5, lap_count=3, notes="n")
    result = sync_loop.run_pass(server)
    assert result.pulled == 1 and result.stopped is None
    row = row_by_sha(remote["sha256"])
    assert (row["filename"], row["driver_name"], row["track_name"], row["notes"]) == ("theirs.xrk", "Sam", "Lime Rock", "n")
    assert (row["recorded_at"], row["duration_s"], row["lap_count"]) == ("2026-10-09T20:17:51", 61.5, 3)
    assert row["remote_rev"] == remote["rev"] and row["dirty"] == [] and row["local_path"] is None
    assert row["source"] in ("manual_upload", "aim_device") and row["aim_session_id"] == "theirs"
    assert state_of(row) == "on_server"


def test_pull_handles_missing_numbers_on_the_server(server):
    remote = server.add_remote(b"theirs")
    sync_loop.run_pass(server)
    row = row_by_sha(remote["sha256"])
    assert row["duration_s"] == 0 and row["lap_count"] == 0 and row["recorded_at"] is None


def test_pull_updates_non_dirty_fields_and_keeps_dirty_ones(server):
    entry = local(remote_rev=1)
    server.add_remote(b"local bytes", driver_name="Old")
    session_store.update_session(entry["id"], notes="mine")          # edited here, not yet pushed
    server.touch(entry["sha256"], driver_name="Newer", notes="theirs")
    server.persistent_errors["patch_session"] = SyncUnreachable("stop after the pull")
    result = sync_loop.run_pass(server)
    assert result.stopped == "unreachable"
    row = session_store.get_session(entry["id"])
    assert row["driver_name"] == "Newer" and row["notes"] == "mine" and row["dirty"] == ["notes"]
    assert row["remote_rev"] == 2


def test_pull_tombstone_keeps_a_session_with_a_file_listed_as_local_only(server):
    entry = local(remote_rev=1, track_name="Lime Rock")
    server.add_remote(b"local bytes")
    server.tombstone(entry["sha256"])
    result = sync_loop.run_pass(server)
    assert result.pulled == 1
    row = session_store.get_session(entry["id"])
    assert state_of(row) == "local_only" and row["track_name"] == "Lime Rock"
    assert (row["remote_rev"], row["upload_requested"], row["pending_delete"]) == (None, False, False)
    assert session_store.session_file_path("run.xrk").read_bytes() == b"local bytes"  # nobody loses a copy


def test_pull_tombstone_removes_a_row_with_no_file_here(server):
    remote = server.add_remote(b"elsewhere")
    sync_loop.run_pass(server)
    server.tombstone(remote["sha256"])
    sync_loop.run_pass(server)
    assert session_store.list_sessions() == []


def test_a_restore_links_the_local_copy_again_without_a_duplicate(server):
    entry = local(remote_rev=1)
    server.add_remote(b"local bytes", filename="run.xrk")
    server.tombstone(entry["sha256"])
    sync_loop.run_pass(server)
    server.role = "admin"
    server.restore_session(entry["sha256"])
    sync_loop.run_pass(server)
    [row] = session_store.list_sessions()
    assert row["id"] == entry["id"] and state_of(row) == "synced"


def test_unsent_edits_survive_a_delete_and_go_up_after_the_restore(server):
    entry = local(remote_rev=1)
    server.add_remote(b"local bytes", filename="run.xrk")
    session_store.update_session(entry["id"], notes="written offline")
    server.tombstone(entry["sha256"])
    sync_loop.run_pass(server)
    assert session_store.get_session(entry["id"])["notes"] == "written offline"
    server.role = "admin"
    server.restore_session(entry["sha256"])
    sync_loop.run_pass(server)
    assert server.rows[entry["sha256"]]["notes"] == "written offline"
    assert session_store.get_session(entry["id"])["dirty"] == []


def test_pull_tombstone_for_a_row_never_seen_is_ignored(server):
    remote = server.add_remote(b"ghost")
    server.tombstone(remote["sha256"])
    assert sync_loop.run_pass(server).stopped is None
    assert session_store.list_sessions() == []
    assert sync_state.load()["cursor"] == 2


def test_pull_pages_advance_the_cursor_and_survive_an_empty_page(server):
    for i in range(5):
        server.add_remote(f"file {i}".encode(), filename=f"f{i}.xrk")
    server.max_page = 2
    result = sync_loop.run_pass(server)
    assert result.pulled == 5 and len(session_store.list_sessions()) == 5
    assert sync_state.load()["cursor"] == 5
    again = sync_loop.run_pass(server)                       # nothing new: an empty page
    assert again.pulled == 0 and again.stopped is None and sync_state.load()["cursor"] == 5


def test_a_page_of_exactly_the_limit_does_not_loop_forever(server):
    for i in range(2):
        server.add_remote(f"file {i}".encode())
    server.max_page = 2
    sync_loop.run_pass(server)
    assert server.calls.count("changes") == 1                # more=false after exactly two rows


def test_cursor_is_saved_only_after_a_page_is_applied(server):
    for i in range(5):
        server.add_remote(f"file {i}".encode())
    server.max_page = 2
    calls = {"n": 0}
    real = server.changes

    def flaky(since, limit=500):
        calls["n"] += 1
        if calls["n"] == 3:
            raise SyncUnreachable("dropped")
        return real(since, limit)

    server.changes = flaky
    assert sync_loop.run_pass(server).stopped == "unreachable"
    assert sync_state.load()["cursor"] == 4 and len(session_store.list_sessions()) == 4
    server.changes = real
    sync_loop.run_pass(server)
    assert sync_state.load()["cursor"] == 5 and len(session_store.list_sessions()) == 5


def test_a_known_hash_that_was_never_uploaded_is_adopted_not_duplicated(server):
    entry = local()                                           # same bytes were uploaded by someone else
    remote = server.add_remote(b"local bytes", filename="theirs.xrk", driver_name="Sam")
    sync_loop.run_pass(server)
    rows = session_store.list_sessions()
    assert len(rows) == 1 and rows[0]["id"] == entry["id"]
    assert rows[0]["remote_rev"] == remote["rev"] and rows[0]["driver_name"] == "Sam"
    assert "put_blob" not in server.calls


def test_a_remote_rename_renames_the_cached_file(server):
    entry = local("old.xrk", b"data", remote_rev=1)
    server.add_remote(b"data", filename="old.xrk")
    server.touch(entry["sha256"], filename="renamed.xrk")
    sync_loop.run_pass(server)
    row = session_store.get_session(entry["id"])
    assert row["filename"] == "renamed.xrk" and row["aim_session_id"] == "renamed"
    assert session_store.session_file_path("renamed.xrk").read_bytes() == b"data"
    assert not session_store.session_file_path("old.xrk").exists()


def test_a_remote_rename_onto_a_taken_name_uses_the_suffix_rule(server):
    local("taken.xrk", b"other file")
    entry = local("old.xrk", b"data", remote_rev=1)
    server.add_remote(b"data", filename="old.xrk")
    server.touch(entry["sha256"], filename="taken.xrk")
    sync_loop.run_pass(server)
    row = session_store.get_session(entry["id"])
    assert row["filename"] == "taken_2.xrk" and session_store.session_file_path("taken_2.xrk").read_bytes() == b"data"
    assert session_store.session_file_path("taken.xrk").read_bytes() == b"other file"


def test_a_remote_rename_does_not_override_a_local_rename_in_flight(server):
    entry = local("old.xrk", b"data", remote_rev=1)
    server.add_remote(b"data", filename="old.xrk")
    session_store.update_session(entry["id"], filename="mine.xrk")      # dirty: ["filename"]
    server.touch(entry["sha256"], filename="theirs.xrk")
    server.persistent_errors["patch_session"] = SyncUnreachable("stop")
    sync_loop.run_pass(server)
    assert session_store.get_session(entry["id"])["filename"] == "mine.xrk"


# ─── Uploads (manual) ────────────────────────────────────────────────────────


def test_upload_only_for_requested_rows(server):
    wanted = local("wanted.xrk", b"wanted", upload_requested=True)
    local("private.xrk", b"private")
    result = sync_loop.run_pass(server)
    assert result.uploaded == 1
    assert set(server.blobs) == {wanted["sha256"]} and set(server.rows) == {wanted["sha256"]}
    assert session_store.get_session(wanted["id"])["remote_rev"] == 1
    assert state_of(row_by_sha(sha(b"private"))) == "local_only"


def test_upload_skips_rows_still_being_indexed(server):
    entry = local(upload_requested=True, index_status="pending")
    assert sync_loop.run_pass(server).uploaded == 0 and server.blobs == {}
    session_store.update_session(entry["id"], index_status="ok")
    assert sync_loop.run_pass(server).uploaded == 1


def test_upload_skips_rows_without_a_hash_or_a_file(server):
    a = local("a.xrk", b"a", upload_requested=True)
    session_store.update_session(a["id"], sha256=None)
    local("b.xrk", b"b", file=False, upload_requested=True)
    assert sync_loop.run_pass(server).uploaded == 0 and server.blobs == {}


def test_upload_skips_rows_marked_for_deletion(server):
    local(upload_requested=True, pending_delete=True)
    assert sync_loop.run_pass(server).uploaded == 0


def test_upload_clears_the_request_and_dirty_and_stores_the_rev(server):
    entry = local("run.xrk", b"bytes", upload_requested=True)
    session_store.update_session(entry["id"], driver_name="Pat", notes="wet", lap_count=3, duration_s=61.0)
    sync_loop.run_pass(server)
    row = session_store.get_session(entry["id"])
    assert (row["upload_requested"], row["dirty"], row["remote_rev"]) == (False, [], 1)
    sent = server.rows[row["sha256"]]
    assert (sent["driver_name"], sent["notes"], sent["lap_count"], sent["duration_s"]) == ("Pat", "wet", 3, 61.0)
    assert sent["filename"] == "run.xrk" and sent["size_bytes"] == len(b"bytes")
    assert state_of(row) == "synced"


def test_upload_adopts_an_existing_row_and_pushes_only_what_differs(server):
    entry = local("run.xrk", b"bytes", upload_requested=True)
    session_store.update_session(entry["id"], driver_name="Local", notes="mine")
    session_store.update_session(entry["id"], driver_name="Local")   # still dirty
    server.add_remote(b"bytes", filename="run.xrk", driver_name="Theirs", notes="theirs")
    sync_state.save({**sync_state.load(), "cursor": 1})              # this laptop already read past it
    sync_loop.run_pass(server)
    row = session_store.get_session(entry["id"])
    assert row["remote_rev"] is not None and row["upload_requested"] is False and row["dirty"] == []
    assert server.rows[row["sha256"]]["notes"] == "mine"             # our unsent edits went up as a PATCH
    assert server.rows[row["sha256"]]["driver_name"] == "Local"
    assert "put_blob" in server.calls


def test_adoption_takes_the_servers_values_for_fields_we_did_not_edit(server):
    entry = local("run.xrk", b"bytes", upload_requested=True)
    session_store.update_session(entry["id"], notes="mine")
    server.add_remote(b"bytes", filename="run.xrk", driver_name="Theirs")
    sync_state.save({**sync_state.load(), "cursor": 1})
    sync_loop.run_pass(server)
    assert session_store.get_session(entry["id"])["driver_name"] == "Theirs"


def test_a_413_clears_the_request_and_tells_the_user(server):
    entry = local(upload_requested=True)
    server.reject_blob_with = 413
    result = sync_loop.run_pass(server)
    assert result.stopped is None
    row = session_store.get_session(entry["id"])
    assert row["upload_requested"] is False and row["remote_rev"] is None
    assert any("run.xrk" in n and "too large" in n.lower() for n in sync_state.load()["notices"])


def test_a_hash_mismatch_clears_the_request_and_tells_the_user(server):
    entry = local(upload_requested=True)
    server.errors["put_blob"] = __import__("services.sync_client", fromlist=["SyncRejected"]).SyncRejected(422, "hash_mismatch")
    sync_loop.run_pass(server)
    assert session_store.get_session(entry["id"])["upload_requested"] is False
    assert any("changed" in n.lower() or "corrupt" in n.lower() for n in sync_state.load()["notices"])


def test_an_unreachable_upload_keeps_the_request(server):
    entry = local(upload_requested=True)
    server.errors["put_blob"] = SyncUnreachable("dropped")
    assert sync_loop.run_pass(server).stopped == "unreachable"
    assert session_store.get_session(entry["id"])["upload_requested"] is True
    assert sync_loop.run_pass(server).uploaded == 1                  # the next pass finishes it


# ─── Edits ───────────────────────────────────────────────────────────────────


def test_edits_are_patched_and_dirty_cleared(server):
    entry = local(remote_rev=1)
    server.add_remote(b"local bytes")
    session_store.update_session(entry["id"], notes="wet", driver_name="Sam")
    result = sync_loop.run_pass(server)
    assert result.patched == 1
    row = session_store.get_session(entry["id"])
    assert row["dirty"] == [] and row["remote_rev"] == 2
    assert (server.rows[row["sha256"]]["notes"], server.rows[row["sha256"]]["driver_name"]) == ("wet", "Sam")
    assert state_of(row) == "synced"


def test_patch_clears_dirty_only_if_the_value_is_unchanged_since_it_was_sent(server):
    entry = local(remote_rev=1)
    server.add_remote(b"local bytes")
    session_store.update_session(entry["id"], notes="first", driver_name="Pat")

    def edit_while_in_flight(digest, fields):
        session_store.update_session(entry["id"], notes="second")   # the user keeps typing

    server.on_patch = edit_while_in_flight
    sync_loop.run_pass(server)
    row = session_store.get_session(entry["id"])
    assert row["dirty"] == ["notes"] and row["notes"] == "second"     # driver_name went through, notes did not
    sync_loop.run_pass(server)
    assert session_store.get_session(entry["id"])["dirty"] == []
    assert server.rows[entry["sha256"]]["notes"] == "second"


def test_a_row_that_was_never_uploaded_is_not_patched(server):
    local(upload_requested=False)
    session_store.update_session(session_store.list_sessions()[0]["id"], notes="x")
    assert sync_loop.run_pass(server).patched == 0 and "patch_session" not in server.calls


def test_patching_a_session_the_server_forgot_resets_the_link(server):
    entry = local(remote_rev=7)
    session_store.update_session(entry["id"], notes="x")
    sync_loop.run_pass(server)                                        # the fake has no such row: 404
    row = session_store.get_session(entry["id"])
    assert row["remote_rev"] is None and row["dirty"] == []
    assert any("not on the team server" in n for n in sync_state.load()["notices"])


def test_patching_a_session_deleted_meanwhile_is_left_for_the_next_pull(server):
    entry = local(remote_rev=1)
    server.add_remote(b"local bytes")
    session_store.update_session(entry["id"], notes="x")
    server.tombstone(entry["sha256"])
    sync_loop.run_pass(server)                                        # pull unlinks the row; nothing to patch
    assert state_of(session_store.get_session(entry["id"])) == "local_only"
    assert server.rows[entry["sha256"]]["notes"] == "" and "patch_session" not in server.calls


# ─── Deletes ─────────────────────────────────────────────────────────────────


def test_forbidden_delete_clears_pending_and_notifies(server):
    entry = local(remote_rev=1, pending_delete=True)
    server.add_remote(b"local bytes")
    result = sync_loop.run_pass(server)
    assert result.stopped is None and result.deleted == 0
    row = session_store.get_session(entry["id"])
    assert row["pending_delete"] is False
    assert any("permission" in n.lower() for n in sync_state.load()["notices"])
    sync_loop.run_pass(server)                                        # never retried
    assert server.calls.count("delete_session") == 1


def test_an_admin_delete_keeps_the_session_listed_as_local_only():
    server = FakeServer(role="admin")
    entry = local(remote_rev=1, pending_delete=True)
    server.add_remote(b"local bytes", filename="run.xrk")
    result = sync_loop.run_pass(server)
    assert result.deleted == 1
    assert server.rows[entry["sha256"]]["deleted_at"]
    assert state_of(session_store.get_session(entry["id"])) == "local_only"
    assert session_store.session_file_path("run.xrk").read_bytes() == b"local bytes"


def test_an_admin_delete_of_a_session_with_no_file_here_removes_the_row():
    server = FakeServer(role="admin")
    server.add_remote(b"elsewhere")
    sync_loop.run_pass(server)
    [row] = session_store.list_sessions()
    session_store.update_session(row["id"], pending_delete=True)
    assert sync_loop.run_pass(server).deleted == 1
    assert session_store.list_sessions() == []


def test_deleting_something_the_server_never_had_just_unlinks_it():
    server = FakeServer(role="admin")
    entry = local(remote_rev=9, pending_delete=True)
    assert sync_loop.run_pass(server).deleted == 1
    assert state_of(session_store.get_session(entry["id"])) == "local_only"
    assert sync_loop.run_pass(server).deleted == 0                    # not retried


# ─── Failures ────────────────────────────────────────────────────────────────


def test_a_401_stops_the_pass_and_keeps_the_queue(server):
    entry = local(upload_requested=True)
    server.errors["changes"] = SyncUnauthorized("expired")
    result = sync_loop.run_pass(server)
    assert result.stopped == "unauthorized" and result.uploaded == 0
    assert session_store.get_session(entry["id"])["upload_requested"] is True
    assert server.calls.count("changes") == 1                         # no retry loop


def test_a_401_part_way_through_keeps_everything_still_queued(server):
    a = local("a.xrk", b"a", upload_requested=True)
    b = local("b.xrk", b"b", upload_requested=True)
    real = server.put_blob
    seen = []

    def second_upload_is_unauthorised(digest, path):
        seen.append(digest)
        if len(seen) == 2:
            raise SyncUnauthorized("revoked")
        return real(digest, path)

    server.put_blob = second_upload_is_unauthorised
    result = sync_loop.run_pass(server)
    assert result.stopped == "unauthorized" and result.uploaded == 1
    flags = sorted(r["upload_requested"] for r in session_store.list_sessions())
    assert flags == [False, True]
    assert {a["id"], b["id"]} == {r["id"] for r in session_store.list_sessions()}


def test_an_old_client_is_told_to_update_and_nothing_else_is_called(server, monkeypatch):
    server.min_client_version = "9.0.0"
    monkeypatch.setattr(sync_loop, "CLIENT_VERSION", "1.0.0")
    local(upload_requested=True)
    result = sync_loop.run_pass(server)
    assert result.stopped == "incompatible" and server.calls == ["meta"]


def test_an_unreachable_server_stops_at_the_first_call(server):
    server.errors["meta"] = SyncUnreachable("no network")
    result = sync_loop.run_pass(server)
    assert result.stopped == "unreachable" and server.calls == ["meta"]


def test_last_sync_is_recorded_after_a_good_pass(server):
    assert sync_state.load()["last_sync"] is None
    sync_loop.run_pass(server)
    assert sync_state.load()["last_sync"] is not None
    stamp = sync_state.load()["last_sync"]
    server.errors["meta"] = SyncUnreachable("x")
    sync_loop.run_pass(server)
    assert sync_state.load()["last_sync"] == stamp                    # a failed pass is not a sync


# ─── The runner ──────────────────────────────────────────────────────────────


def runner(server, **kw):
    kw.setdefault("is_blocked", lambda: False)
    kw.setdefault("backfill_done", lambda: True)
    return sync_loop.SyncRunner(lambda: server, **kw)


def test_status_is_off_when_no_server_is_configured():
    r = sync_loop.SyncRunner(lambda: None, is_blocked=lambda: False, backfill_done=lambda: True,
                             configured=lambda: False)
    assert r.run_once() is None and r.status()["state"] == "off"


def test_status_is_signed_out_when_configured_but_there_is_no_client():
    r = sync_loop.SyncRunner(lambda: None, is_blocked=lambda: False, backfill_done=lambda: True,
                             configured=lambda: True)
    assert r.run_once() is None and r.status()["state"] == "signed_out"


def test_a_good_pass_is_idle_with_the_queue_count_and_notices():
    server = FakeServer(role="admin")
    local("a.xrk", b"a", upload_requested=True)
    r = runner(server)
    local("b.xrk", b"b", upload_requested=True, pending_delete=True)  # not counted: it is being deleted
    assert r.status()["queued_uploads"] == 1
    r.run_once()
    status = r.status()
    assert status["state"] == "idle" and status["queued_uploads"] == 0 and status["last_sync"]


def test_a_401_marks_the_runner_signed_out(server):
    server.persistent_errors["changes"] = SyncUnauthorized("expired")
    r = runner(server)
    r.run_once()
    assert r.status()["state"] == "signed_out"


def test_an_old_client_marks_the_runner_update_required(server, monkeypatch):
    server.min_client_version = "9.0.0"
    monkeypatch.setattr(sync_loop, "CLIENT_VERSION", "1.0.0")
    r = runner(server)
    r.run_once()
    assert r.status()["state"] == "update_required"


def test_unreachable_backs_off_from_10_s_to_300_and_recovers(server):
    r = runner(server)
    assert r.delay == 10
    server.persistent_errors["meta"] = SyncUnreachable("down")
    seen = []
    for _ in range(5):
        r.run_once()
        seen.append(r.delay)
    assert seen == [20, 40, 80, 160, 300] and r.status()["state"] == "offline"
    server.persistent_errors.clear()
    r.run_once()
    assert r.delay == 10 and r.status()["state"] == "idle"


def test_a_pass_is_skipped_during_a_logger_pull_or_live_view(server):
    r = runner(server, is_blocked=lambda: True)
    assert r.run_once() is None and server.calls == []


def test_the_default_blocker_sees_an_active_pull(monkeypatch):
    from services import aim_pull_progress

    monkeypatch.setattr(aim_pull_progress, "snapshot", lambda: {"active": True})
    assert sync_loop.default_is_blocked() is True
    monkeypatch.setattr(aim_pull_progress, "snapshot", lambda: {"active": False})
    monkeypatch.setattr(sync_loop, "_live_view_active", lambda: True)
    assert sync_loop.default_is_blocked() is True
    monkeypatch.setattr(sync_loop, "_live_view_active", lambda: False)
    assert sync_loop.default_is_blocked() is False


def test_a_pass_waits_for_the_hash_backfill(server):
    r = runner(server, backfill_done=lambda: False)
    assert r.run_once() is None and server.calls == []


def test_only_one_pass_runs_at_a_time(server):
    r = runner(server)
    assert r._pass_lock.acquire(blocking=False)
    try:
        assert r.run_once() is None and server.calls == []
    finally:
        r._pass_lock.release()
    assert r.run_once() is not None


def test_request_pass_wakes_the_loop_thread(server):
    import threading

    ran = threading.Event()
    r = runner(server, interval=3600)
    real = r.run_once

    def spy():
        result = real()
        ran.set()
        return result

    r.run_once = spy
    r.start()
    try:
        r.request_pass()
        assert ran.wait(5)
    finally:
        r.stop()
    assert "meta" in server.calls


def test_stop_ends_the_thread_promptly(server):
    r = runner(server, interval=3600)
    r.start()
    r.stop()
    assert r._thread is None or not r._thread.is_alive()


# ─── Untrusted server data and start-up timing ───────────────────────────────


@pytest.mark.parametrize("hostile", ["../../evil.xrk", "..", ".", "a/b/c.xrk", "C:\\Windows\\x.xrk", "nul.xrk", "x\x00y.xrk", "  .xrk"])
def test_a_hostile_filename_from_the_server_never_breaks_the_pull_or_escapes_the_folder(server, hostile):
    server.add_remote(b"theirs", filename=hostile)
    result = sync_loop.run_pass(server)
    assert result.stopped is None and result.pulled == 1
    [row] = session_store.list_sessions()
    name = row["filename"]
    assert name and "/" not in name and "\\" not in name and name not in (".", "..") and "\x00" not in name
    assert session_store.session_file_path(name).parent == session_store.SESSIONS_DIR.resolve()
    assert sync_state.load()["cursor"] == 1                       # the page was applied, so the cursor moved on


def test_a_hostile_rename_from_the_server_does_not_poison_later_passes(server):
    entry = local("old.xrk", b"data", remote_rev=1)
    server.add_remote(b"data", filename="old.xrk")
    server.touch(entry["sha256"], filename="../../etc/passwd")
    assert sync_loop.run_pass(server).stopped is None
    row = session_store.get_session(entry["id"])
    assert "/" not in row["filename"] and session_store.session_file_path(row["filename"]).read_bytes() == b"data"
    assert sync_loop.run_pass(server).stopped is None


def test_a_loop_that_found_the_backfill_unfinished_tries_again_soon_not_a_minute_later(server):
    import threading

    state = {"done": False}
    ran = threading.Event()
    r = sync_loop.SyncRunner(
        lambda: server, interval=3600, is_blocked=lambda: False, backfill_done=lambda: state["done"],
        skip_retry=0.01,
    )
    real = r.run_once

    def spy():
        result = real()
        if result is not None:
            ran.set()
        return result

    r.run_once = spy
    r.start()
    try:
        state["done"] = True            # the backfill finishes a moment after launch
        assert ran.wait(5)
    finally:
        r.stop()


def test_a_loop_that_is_blocked_by_a_logger_pull_tries_again_soon(server):
    import threading

    blocked = {"now": True}
    ran = threading.Event()
    r = sync_loop.SyncRunner(
        lambda: server, interval=3600, is_blocked=lambda: blocked["now"], backfill_done=lambda: True,
        skip_retry=0.01,
    )
    real = r.run_once
    r.run_once = lambda: (lambda res: (ran.set() if res is not None else None, res)[1])(real())
    r.start()
    try:
        blocked["now"] = False
        assert ran.wait(5)
    finally:
        r.stop()
