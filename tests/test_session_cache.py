"""Session LRU cache for parsed logs."""

from __future__ import annotations

from conftest import make_log
from services.session_cache import SessionCache
from state import state


def test_lru_evicts_oldest(tmp_path):
    cache = SessionCache(max_entries=2)
    f1 = tmp_path / "a.xrk"
    f2 = tmp_path / "b.xrk"
    f3 = tmp_path / "c.xrk"
    for f in (f1, f2, f3):
        f.write_bytes(b"x")

    cache.put("a", object(), "a.xrk", f1)
    cache.put("b", object(), "b.xrk", f2)
    cache.get("a")  # touch a
    cache.put("c", object(), "c.xrk", f3)

    assert cache.get("b") is None
    assert cache.get("a") is not None
    assert cache.get("c") is not None


def test_get_valid_invalidates_on_file_change(tmp_path):
    cache = SessionCache()
    xrk = tmp_path / "lap.xrk"
    xrk.write_bytes(b"v1")
    sentinel = object()
    cache.put("id1", sentinel, "lap.xrk", xrk)

    assert cache.get_valid("id1", xrk) is not None

    xrk.write_bytes(b"v2-changed")
    assert cache.get_valid("id1", xrk) is None
    assert cache.get("id1") is None


def test_active_entry_is_never_evicted_by_lru(tmp_path):
    """Pulling or exporting other sessions must not unload the one on screen."""
    cache = SessionCache(max_entries=2)
    cache.put("a", object(), "a.xrk")
    cache.set_active("a")
    for other in ("b", "c", "d"):
        cache.put(other, object(), f"{other}.xrk")
    assert cache.active_id == "a"
    assert cache.keys() == ["a", "d"]


def test_background_parses_do_not_push_out_opened_sessions():
    cache = SessionCache(max_entries=3)
    for sid in ("opened-1", "opened-2", "opened-3"):
        cache.put(sid, object(), f"{sid}.xrk")

    for n in range(5):
        cache.put(f"pulled-{n}", object(), f"pulled-{n}.xrk", background=True)

    # One opened session made room; after that each pull replaced the last.
    assert sorted(cache.keys()) == ["opened-2", "opened-3", "pulled-4"]


def test_get_or_load_parses_once_per_file_version(tmp_path):
    cache = SessionCache()
    f = tmp_path / "a.xrk"
    f.write_bytes(b"v1")
    calls = []

    def loader():
        calls.append(1)
        return object()

    first = cache.get_or_load("a", f, loader)
    assert cache.get_or_load("a", f, loader) is first
    assert len(calls) == 1

    f.write_bytes(b"v2-longer")
    assert cache.get_or_load("a", f, loader) is not first
    assert len(calls) == 2


def test_get_valid_for_deleted_file_evicts_and_deactivates(tmp_path):
    cache = SessionCache()
    f = tmp_path / "a.xrk"
    f.write_bytes(b"x")
    cache.put("a", object(), "a.xrk", f)
    cache.set_active("a")
    f.unlink()
    assert cache.get_valid("a", f) is None
    assert cache.active_id is None


def test_rebind_file_attaches_fingerprint_and_updates_name(tmp_path):
    cache = SessionCache()
    f = tmp_path / "a.xrk"
    f.write_bytes(b"x")
    sentinel = object()
    cache.put("a", sentinel, "old.xrk")  # no fingerprint yet
    assert cache.get_valid("a", f) is None  # would evict; re-put for the next step
    cache.put("a", sentinel, "old.xrk")
    cache.rebind_file("a", f, "new.xrk")
    assert cache.get_valid("a", f) == (sentinel, "new.xrk")


def test_rebind_unknown_id_is_a_noop(tmp_path):
    f = tmp_path / "a.xrk"
    f.write_bytes(b"x")
    cache = SessionCache()
    cache.rebind_file("ghost", f)
    assert cache.keys() == []


def test_clear_and_evict():
    cache = SessionCache()
    cache.put("a", object(), "a")
    cache.put("b", object(), "b")
    cache.set_active("a")
    cache.evict("a")
    assert cache.keys() == ["b"] and cache.active_id is None
    cache.clear()
    assert cache.keys() == []


def test_renaming_active_session_keeps_cache_valid(tmp_path):
    """``state.filename = ...`` re-puts the entry with an empty fingerprint,
    so the next ``get_valid`` evicts a perfectly good in-memory log."""
    from services.session_cache import session_cache

    f = tmp_path / "a.xrk"
    f.write_bytes(b"x")
    log = make_log({"RPM": ([0, 10], [1.0, 2.0], "rpm")})
    session_cache.put("A", log, "a.xrk", f)
    session_cache.set_active("A")
    state.filename = "renamed.xrk"
    assert session_cache.get_valid("A", f) is not None
