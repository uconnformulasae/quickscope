"""Only the local UI may drive the backend: Host, Origin and CORS checks."""

from __future__ import annotations

import pytest


@pytest.mark.parametrize("host", ["evil.example", "evil.example:8000", "192.168.1.50:8000", ""])
def test_http_rejects_a_foreign_host(api_client, host):
    """DNS rebinding reaches the backend under the attacker's hostname."""
    res = api_client.get("/api/sessions", headers={"Host": host})
    assert res.status_code == 403


@pytest.mark.parametrize("host", ["localhost:8000", "127.0.0.1:8000", "127.0.0.1", "[::1]:8000"])
def test_http_accepts_this_machine(api_client, host):
    assert api_client.get("/api/sessions", headers={"Host": host}).status_code == 200


@pytest.mark.parametrize("origin", ["https://evil.example", "null", "http://localhost.evil.example"])
def test_cross_site_upload_is_rejected_before_it_touches_disk(api_client, origin, isolated_data_dir):
    """A multipart POST is a "simple" request: CORS never preflights it."""
    res = api_client.post(
        "/api/upload",
        files={"file": ("run1.xrk", b"bytes", "application/octet-stream")},
        headers={"Origin": origin},
    )
    assert res.status_code == 403
    assert list((isolated_data_dir / "sessions").iterdir()) == []


@pytest.mark.parametrize(
    "origin",
    [
        "app://quickscope",
        "http://localhost:5173",  # npm run dev, and the Docker frontend
        "http://127.0.0.1:5173",
        "http://localhost:4173",  # vite preview
        "http://127.0.0.1:8000",  # the backend's own docs page
    ],
)
def test_requests_from_the_ui_origins_pass(api_client, origin):
    assert api_client.get("/api/sessions", headers={"Origin": origin}).status_code == 200


@pytest.mark.parametrize("origin", ["http://localhost:8888", "http://127.0.0.1:3000"])
def test_another_local_server_s_page_is_not_a_ui_origin(api_client, origin):
    """A notebook or another dev server on this machine serves pages too, and
    they must not inherit the local UI's access to the API."""
    assert api_client.get("/api/sessions", headers={"Origin": origin}).status_code == 403


@pytest.mark.parametrize("site", ["cross-site", "same-site"])
def test_a_site_s_originless_get_is_rejected(api_client, site):
    """A no-Origin GET (an <img>, a link, a no-cors fetch) has no Origin for the
    guard to match, but the browser still says where it came from. A page on
    another port of this machine is "same-site": the port is not part of a site."""
    assert api_client.get("/api/sessions", headers={"Sec-Fetch-Site": site}).status_code == 403


@pytest.mark.parametrize("site", ["same-origin", "none"])
def test_the_api_s_own_pages_and_typed_urls_still_work(api_client, site):
    assert api_client.get("/api/sessions", headers={"Sec-Fetch-Site": site}).status_code == 200


def test_a_client_that_is_not_a_browser_is_unaffected(api_client):
    """curl, scripts and the test suite send no Sec-Fetch-Site at all."""
    assert api_client.get("/api/sessions").status_code == 200


def test_allowed_hosts_env_opts_other_machines_in(api_client, monkeypatch):
    # Opting in also makes a token mandatory; see tests/test_api_token.py.
    monkeypatch.setenv("QUICKSCOPE_API_TOKEN", "s3cret")
    lan = {
        "Host": "192.168.1.50:8000",
        "Origin": "http://192.168.1.50:5173",
        "X-QuickScope-Token": "s3cret",
    }
    assert api_client.get("/api/sessions", headers=lan).status_code == 403
    monkeypatch.setenv("QUICKSCOPE_ALLOWED_HOSTS", "192.168.1.50")
    assert api_client.get("/api/sessions", headers=lan).status_code == 200


def test_live_ws_rejects_a_foreign_host(api_client):
    from starlette.websockets import WebSocketDisconnect

    with pytest.raises(WebSocketDisconnect) as exc:
        with api_client.websocket_connect("/api/live/ws", headers={"host": "evil.example"}):
            pass
    assert exc.value.code == 1008


def test_cors_trusts_the_local_ui_but_not_null_or_other_sites(api_client):
    """Origin: null comes from any site's sandboxed iframe, so it must not be
    trusted; the packaged app uses app://quickscope instead."""
    def allowed(origin):
        res = api_client.get("/api/sessions", headers={"Origin": origin})
        return res.headers.get("access-control-allow-origin") == origin

    assert allowed("app://quickscope")
    assert allowed("http://localhost:5173")
    assert allowed("http://127.0.0.1:8000")
    assert not allowed("null")
    assert not allowed("https://evil.example")
    assert not allowed("app://evil")
    assert not allowed("http://localhost:8888")


def test_cors_preflight_answers_only_the_local_ui(api_client):
    def preflight(origin):
        return api_client.options(
            "/api/derived/evaluate",
            headers={"Origin": origin, "Access-Control-Request-Method": "POST"},
        )

    ok = preflight("http://localhost:5173")
    assert ok.status_code == 200
    assert ok.headers["access-control-allow-origin"] == "http://localhost:5173"
    refused = preflight("https://evil.example")
    assert refused.status_code == 403
    assert "access-control-allow-origin" not in refused.headers
