import json

import pytest
from fastapi.testclient import TestClient

from main import app
from sanitize import InvalidInput, validate_sync_url
from services import settings_store

client = TestClient(app)


TEAM = "http://137.99.8.39:8765"
SHIPPED_DEFAULT = settings_store.DEFAULTS["sync_server_url"]    # read before conftest blanks it


def test_the_app_ships_pointing_at_the_team_server(monkeypatch):
    assert SHIPPED_DEFAULT == TEAM
    monkeypatch.setitem(settings_store.DEFAULTS, "sync_server_url", SHIPPED_DEFAULT)
    assert client.get("/api/settings").json()["sync_server_url"] == TEAM


def test_a_cleared_address_goes_back_to_the_team_server(monkeypatch):
    monkeypatch.setitem(settings_store.DEFAULTS, "sync_server_url", SHIPPED_DEFAULT)
    client.put("/api/settings", json={"sync_server_url": ""})
    assert client.get("/api/settings").json()["sync_server_url"] == TEAM


def test_a_blank_address_saved_by_an_older_build_becomes_the_team_server(monkeypatch):
    monkeypatch.setitem(settings_store.DEFAULTS, "sync_server_url", SHIPPED_DEFAULT)
    settings_store.SETTINGS_FILE.write_text(json.dumps({"aim_device_ip": "10.0.0.1", "sync_server_url": ""}))
    assert settings_store.load()["sync_server_url"] == TEAM


@pytest.mark.parametrize("raw,expected", [
    ("", ""),
    ("   ", ""),
    ("https://sync.example.org", "https://sync.example.org"),
    ("https://sync.example.org/", "https://sync.example.org"),
    (" https://sync.example.org:8443/api/ ", "https://sync.example.org:8443/api"),
    ("http://localhost:8001", "http://localhost:8001"),
    ("http://127.0.0.1:8001/", "http://127.0.0.1:8001"),
    ("http://[::1]:8001", "http://[::1]:8001"),
    ("HTTPS://Sync.Example.ORG", "https://sync.example.org"),
    ("http://137.99.8.39:8765/", "http://137.99.8.39:8765"),
])
def test_validate_sync_url_accepts_and_normalises(raw, expected):
    assert validate_sync_url(raw) == expected


@pytest.mark.parametrize("raw", [
    "http://evil.example", "http://192.168.1.5:8000",
    "http://137.99.8.39", "http://137.99.8.39:8000", "http://137.99.8.40:8765", "http://137.99.8.39.evil.example:8765",
    "ftp://x.example", "javascript:alert(1)", "file:///etc/passwd",
    "https://", "https:///path", "https://user:pw@sync.example.org", "https://sync.example.org?x=1",
    "https://sync.example.org#frag", "sync.example.org", "https://" + "a" * 300 + ".org", "https://bad host.org",
    5, None, ["https://x.org"],
])
def test_validate_sync_url_rejects(raw):
    with pytest.raises(InvalidInput):
        validate_sync_url(raw)


def test_settings_route_saves_and_returns_a_normalised_url():
    res = client.put("/api/settings", json={"sync_server_url": "https://sync.example.org/"})
    assert res.status_code == 200 and res.json()["sync_server_url"] == "https://sync.example.org"
    assert client.get("/api/settings").json()["sync_server_url"] == "https://sync.example.org"


def test_settings_route_rejects_a_bad_url_and_keeps_the_old_one():
    client.put("/api/settings", json={"sync_server_url": "https://sync.example.org"})
    res = client.put("/api/settings", json={"sync_server_url": "http://evil.example"})
    assert res.status_code == 400
    assert settings_store.load()["sync_server_url"] == "https://sync.example.org"


def test_a_hand_edited_bad_url_falls_back_to_the_default(monkeypatch):
    monkeypatch.setitem(settings_store.DEFAULTS, "sync_server_url", SHIPPED_DEFAULT)
    settings_store.SETTINGS_FILE.write_text(json.dumps({"sync_server_url": "http://evil.example"}))
    assert settings_store.load()["sync_server_url"] == TEAM
