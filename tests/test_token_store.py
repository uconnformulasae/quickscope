import os
import stat
import sys

import pytest

from services import settings_store, token_store


class FakeKeyring:
    def __init__(self):
        self.data = {}

    def get_password(self, service, user):
        return self.data.get((service, user))

    def set_password(self, service, user, value):
        self.data[(service, user)] = value

    def delete_password(self, service, user):
        self.data.pop((service, user), None)


def test_token_roundtrip_with_a_keyring(monkeypatch):
    fake = FakeKeyring()
    monkeypatch.setattr(token_store, "_keyring_backend", lambda: fake)
    assert token_store.load_token() is None
    token_store.save_token("tok-123")
    assert token_store.load_token() == "tok-123"
    assert fake.data == {("quickscope-sync", "api-token"): "tok-123"}
    token_store.clear_token()
    assert token_store.load_token() is None and fake.data == {}


def test_save_replaces_the_old_token(monkeypatch):
    fake = FakeKeyring()
    monkeypatch.setattr(token_store, "_keyring_backend", lambda: fake)
    token_store.save_token("old")
    token_store.save_token("new")
    assert token_store.load_token() == "new"


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX file modes")
def test_token_falls_back_to_a_0600_file_when_there_is_no_keyring(monkeypatch, caplog):
    monkeypatch.setattr(token_store, "_keyring_backend", lambda: None)
    with caplog.at_level("WARNING"):
        token_store.save_token("tok-file")
    assert token_store.TOKEN_FILE.read_text() == "tok-file"
    assert stat.S_IMODE(os.stat(token_store.TOKEN_FILE).st_mode) == 0o600
    assert "keyring" in caplog.text.lower()
    assert token_store.load_token() == "tok-file"
    token_store.clear_token()
    assert not token_store.TOKEN_FILE.exists() and token_store.load_token() is None


def test_a_keyring_that_errors_falls_back_to_the_file(monkeypatch):
    class Broken(FakeKeyring):
        def set_password(self, *a):
            raise RuntimeError("locked")

        def get_password(self, *a):
            raise RuntimeError("locked")

    monkeypatch.setattr(token_store, "_keyring_backend", lambda: Broken())
    token_store.save_token("tok")
    assert token_store.load_token() == "tok"


def test_load_prefers_the_keyring_then_the_file(monkeypatch):
    fake = FakeKeyring()
    monkeypatch.setattr(token_store, "_keyring_backend", lambda: fake)
    token_store.TOKEN_FILE.write_text("from-file")
    assert token_store.load_token() == "from-file"
    fake.set_password("quickscope-sync", "api-token", "from-keyring")
    assert token_store.load_token() == "from-keyring"


def test_clear_removes_both_copies(monkeypatch):
    fake = FakeKeyring()
    monkeypatch.setattr(token_store, "_keyring_backend", lambda: fake)
    token_store.save_token("tok")
    token_store.TOKEN_FILE.write_text("stale")
    token_store.clear_token()
    assert token_store.load_token() is None and not token_store.TOKEN_FILE.exists()


def test_token_never_appears_in_settings_json(monkeypatch):
    monkeypatch.setattr(token_store, "_keyring_backend", lambda: None)
    token_store.save_token("tok-secret-xyz")
    settings_store.update({"sync_server_url": "https://sync.example.org"})
    assert "tok-secret-xyz" not in settings_store.SETTINGS_FILE.read_text()


def test_blank_token_is_refused():
    with pytest.raises(ValueError):
        token_store.save_token("   ")
