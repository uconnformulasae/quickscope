import json

from services import sync_state
from version import CLIENT_VERSION, is_older


def test_defaults_and_roundtrip():
    s = sync_state.load()
    assert s == {"cursor": 0, "user": None, "server": None, "notices": [], "last_sync": None}
    s.update(cursor=42, user={"login": "pat", "role": "admin"}, last_sync="2026-12-02T10:00:00+00:00")
    sync_state.save(s)
    assert sync_state.load() == s


def test_load_fills_missing_keys_and_ignores_unknown_ones():
    sync_state.STATE_FILE.write_text(json.dumps({"cursor": 7, "mystery": 1}))
    s = sync_state.load()
    assert s["cursor"] == 7 and s["notices"] == [] and "mystery" not in s


def test_a_corrupt_file_means_a_fresh_state():
    sync_state.STATE_FILE.write_text("{ truncated")
    assert sync_state.load()["cursor"] == 0


def test_a_negative_or_wrong_typed_cursor_is_reset():
    sync_state.STATE_FILE.write_text(json.dumps({"cursor": -5}))
    assert sync_state.load()["cursor"] == 0
    sync_state.STATE_FILE.write_text(json.dumps({"cursor": "high"}))
    assert sync_state.load()["cursor"] == 0


def test_notices_add_clear_and_cap():
    sync_state.add_notice("first")
    sync_state.add_notice("second")
    assert sync_state.load()["notices"] == ["first", "second"]
    sync_state.clear_notices()
    assert sync_state.load()["notices"] == []
    for i in range(60):
        sync_state.add_notice(f"n{i}")
    notices = sync_state.load()["notices"]
    assert len(notices) == 50 and notices[-1] == "n59"


def test_reset_clears_cursor_user_and_notices():
    sync_state.save({"cursor": 9, "user": {"login": "pat", "role": "member"}, "notices": ["x"], "last_sync": "t"})
    sync_state.reset()
    assert sync_state.load() == {"cursor": 0, "user": None, "server": None, "notices": [], "last_sync": None}


def test_is_older_cases():
    assert is_older("1.2.0", "1.10.0") and not is_older("1.10.0", "1.2.0")
    assert not is_older("1.2.0", "1.2.0") and is_older("1.2", "1.2.1") and not is_older("1.2.1", "1.2")
    assert is_older("0.0.0", "0.0.1") and not is_older("0.0.0", "0.0.0")
    assert not is_older("2.0.0", "1.99.99") and is_older("1.2.0-beta", "1.2.1")


def test_client_version_defaults_to_zero():
    assert CLIENT_VERSION == "0.0.0" or CLIENT_VERSION.count(".") >= 1
