import hashlib
import logging
from pathlib import Path

from fastapi.testclient import TestClient

from main import app
from services import sha_backfill
from services import session_store


def sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def add(name: str, data: bytes | None, created: str = "2026-10-01T00:00:00+00:00", **fields):
    if data is not None:
        session_store.session_file_path(name).write_bytes(data)
    entry = session_store.add_session(name, source="manual_upload", **fields)
    # make created_at deterministic
    sessions = session_store._load()
    for s in sessions:
        if s["id"] == entry["id"]:
            s["created_at"] = created
    session_store._save(sessions)
    return entry["id"]


def test_backfill_hashes_rows_with_files():
    a = add("a.xrk", b"aaa")
    b = add("b.xrk", b"bbb")
    assert sha_backfill.run_backfill() == {"hashed": 2, "merged": 0, "missing": 0}
    assert session_store.get_session(a)["sha256"] == sha(b"aaa")
    assert session_store.get_session(b)["sha256"] == sha(b"bbb")


def test_rows_without_files_are_left_alone():
    gone = add("gone.xrk", None)
    assert sha_backfill.run_backfill() == {"hashed": 0, "merged": 0, "missing": 1}
    assert session_store.get_session(gone)["sha256"] is None


def test_already_hashed_rows_are_not_read_again(monkeypatch):
    add("a.xrk", b"aaa")
    sha_backfill.run_backfill()
    monkeypatch.setattr(sha_backfill, "sha256_file", lambda *a, **k: (_ for _ in ()).throw(AssertionError("re-read")))
    assert sha_backfill.run_backfill() == {"hashed": 0, "merged": 0, "missing": 0}


def test_duplicate_hash_keeps_older_row_and_removes_newer_with_its_file(caplog):
    older = add("first.xrk", b"same", created="2026-09-01T00:00:00+00:00", track_name="Lot")
    newer = add("second.xrk", b"same", created="2026-10-01T00:00:00+00:00")
    with caplog.at_level(logging.WARNING):
        counts = sha_backfill.run_backfill()
    assert counts == {"hashed": 2, "merged": 1, "missing": 0}
    assert [s["id"] for s in session_store.list_sessions()] == [older]
    assert session_store.session_file_path("first.xrk").exists()
    assert not session_store.session_file_path("second.xrk").exists()
    assert "first.xrk" in caplog.text and "second.xrk" in caplog.text  # both names are logged


def test_duplicate_rows_sharing_one_file_keep_the_file():
    a = add("a.xrk", b"same", created="2026-09-01T00:00:00+00:00")
    path = str(session_store.session_file_path("a.xrk"))
    b = session_store.add_session("a-copy.xrk", source="manual_upload", local_path=path)["id"]
    assert sha_backfill.run_backfill()["merged"] == 1
    assert [s["id"] for s in session_store.list_sessions()] == [a]
    assert Path(path).exists()
    assert session_store.get_session(b) is None


def test_a_row_hashed_earlier_is_merged_with_a_new_duplicate():
    first = add("first.xrk", b"same", created="2026-09-01T00:00:00+00:00")
    sha_backfill.run_backfill()
    add("second.xrk", b"same", created="2026-10-01T00:00:00+00:00")
    assert sha_backfill.run_backfill()["merged"] == 1
    assert [s["id"] for s in session_store.list_sessions()] == [first]


def test_backfill_is_idempotent():
    add("a.xrk", b"aaa")
    add("b.xrk", b"same", created="2026-09-01T00:00:00+00:00")
    add("c.xrk", b"same", created="2026-10-01T00:00:00+00:00")
    sha_backfill.run_backfill()
    assert sha_backfill.run_backfill() == {"hashed": 0, "merged": 0, "missing": 0}
    assert len(session_store.list_sessions()) == 2


def test_unreadable_file_is_skipped_not_fatal(monkeypatch):
    bad = add("bad.xrk", b"x")
    good = add("good.xrk", b"y")
    real = sha_backfill.sha256_file

    def flaky(path, *a, **k):
        if Path(path).name == "bad.xrk":
            raise PermissionError("locked")
        return real(path, *a, **k)

    monkeypatch.setattr(sha_backfill, "sha256_file", flaky)
    counts = sha_backfill.run_backfill()
    assert counts["hashed"] == 1 and session_store.get_session(bad)["sha256"] is None
    assert session_store.get_session(good)["sha256"] == sha(b"y")


def test_thread_reports_done_and_lifespan_starts_it(isolated_data_dir):
    session_store.session_file_path("a.xrk").write_bytes(b"aaa")
    entry = session_store.add_session("a.xrk", source="manual_upload")
    with TestClient(app):
        assert sha_backfill.wait_done(5)
        assert sha_backfill.backfill_done()
    assert session_store.get_session(entry["id"])["sha256"] == sha(b"aaa")
