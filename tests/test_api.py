"""FastAPI smoke tests (no XRK file required)."""

from __future__ import annotations

from services import settings_store


def test_list_sessions_on_a_fresh_data_dir_is_empty(api_client):
    res = api_client.get("/api/sessions")
    assert res.status_code == 200
    assert res.json() == []  # isolated, empty data dir


def test_settings_returns_exactly_the_defaults_on_a_fresh_data_dir(api_client):
    res = api_client.get("/api/settings")
    assert res.status_code == 200
    assert res.json() == settings_store.DEFAULTS


def test_channels_without_loaded_session(api_client):
    res = api_client.get("/api/channels")
    assert res.status_code == 400
