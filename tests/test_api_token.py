"""The per-launch API token guards every /api call and the live socket."""

from __future__ import annotations

import hashlib
import hmac

import pytest
from starlette.websockets import WebSocketDisconnect

from conftest import LocalTestClient

TOKEN = "a-per-launch-token"
HEADER = "X-QuickScope-Token"


@pytest.fixture
def token(monkeypatch):
    monkeypatch.setenv("QUICKSCOPE_API_TOKEN", TOKEN)
    return TOKEN


@pytest.fixture
def lan_client(monkeypatch):
    """A client that reaches the API over the LAN, which is the opt-in case."""
    monkeypatch.setenv("QUICKSCOPE_ALLOWED_HOSTS", "192.168.1.50")
    from main import app

    with LocalTestClient(app, base_url="http://192.168.1.50:8000") as c:
        yield c


def test_a_request_without_the_token_is_refused(api_client, token):
    res = api_client.get("/api/sessions")
    assert res.status_code == 401
    assert res.json()["detail"]


@pytest.mark.parametrize("presented", ["", "wrong", TOKEN + "x", TOKEN[:-1]])
def test_a_request_with_the_wrong_token_is_refused(api_client, token, presented):
    assert api_client.get("/api/sessions", headers={HEADER: presented}).status_code == 401


def test_a_request_with_the_token_is_served(api_client, token):
    assert api_client.get("/api/sessions", headers={HEADER: TOKEN}).status_code == 200


def test_writes_are_guarded_too(api_client, token, isolated_data_dir):
    """A read-only guard would still leave sessions deletable."""
    assert api_client.delete("/api/sessions/whatever").status_code == 401
    assert api_client.post(
        "/api/upload", files={"file": ("run1.xrk", b"bytes", "application/octet-stream")}
    ).status_code == 401
    assert list((isolated_data_dir / "sessions").iterdir()) == []


def test_this_machine_is_served_without_a_token(api_client, monkeypatch):
    """`npm run dev`, pytest and the golden harness send no token."""
    monkeypatch.delenv("QUICKSCOPE_API_TOKEN", raising=False)
    assert api_client.get("/api/sessions").status_code == 200


def test_the_lan_is_refused_until_a_token_is_set(lan_client, monkeypatch):
    monkeypatch.delenv("QUICKSCOPE_API_TOKEN", raising=False)
    assert lan_client.get("/api/sessions").status_code == 401

    monkeypatch.setenv("QUICKSCOPE_API_TOKEN", TOKEN)
    assert lan_client.get("/api/sessions").status_code == 401
    assert lan_client.get("/api/sessions", headers={HEADER: TOKEN}).status_code == 200


def test_opting_other_machines_in_requires_a_token_here_too(api_client, monkeypatch):
    """Opting in is the moment the API stops being this machine's alone, so the
    loopback exemption ends there as well."""
    monkeypatch.delenv("QUICKSCOPE_API_TOKEN", raising=False)
    monkeypatch.setenv("QUICKSCOPE_ALLOWED_HOSTS", "192.168.1.50")
    assert api_client.get("/api/sessions").status_code == 401


# ─── The live socket ─────────────────────────────────────────────────────────


def test_the_live_socket_is_refused_without_the_token(api_client, token):
    with pytest.raises(WebSocketDisconnect) as exc:
        with api_client.websocket_connect("/api/live/ws"):
            pass
    assert exc.value.code == 1008


def test_the_live_socket_is_refused_with_the_wrong_token(api_client, token):
    with pytest.raises(WebSocketDisconnect):
        with api_client.websocket_connect("/api/live/ws", subprotocols=["quickscope", "wrong"]):
            pass


def test_the_live_socket_accepts_the_token_as_a_subprotocol(api_client, token):
    from unittest.mock import patch

    from test_live_ws_route import _FakeHub

    with patch("routes.live.get_aim_primary_hub", return_value=_FakeHub()):
        with api_client.websocket_connect(
            "/api/live/ws", subprotocols=["quickscope", TOKEN]
        ) as ws:
            assert ws.receive_json()["type"] == "connected"


# ─── Health, and the shell's startup probe ───────────────────────────────────


def test_health_stays_open(api_client, token):
    """The shell has to find its backend before it can authenticate to it, and
    the Docker healthcheck carries no token."""
    res = api_client.get("/api/health")
    assert res.status_code == 200
    assert res.json() == {"app": "quickscope"}


def test_health_proves_it_holds_the_token(api_client, token):
    """A process that grabbed the port can answer 200, but not this."""
    res = api_client.get("/api/health", params={"nonce": "abc123"})
    assert res.status_code == 200
    expected = hmac.new(TOKEN.encode(), b"abc123", hashlib.sha256).hexdigest()
    assert res.json() == {"app": "quickscope", "proof": expected}


def test_the_proof_changes_with_the_nonce(api_client, token):
    """A replayed proof from an earlier probe must not pass the next one."""
    first = api_client.get("/api/health", params={"nonce": "one"}).json()["proof"]
    second = api_client.get("/api/health", params={"nonce": "two"}).json()["proof"]
    assert first != second


def test_health_offers_no_proof_without_a_token(api_client, monkeypatch):
    monkeypatch.delenv("QUICKSCOPE_API_TOKEN", raising=False)
    assert api_client.get("/api/health", params={"nonce": "abc"}).json() == {"app": "quickscope"}


# ─── CORS ────────────────────────────────────────────────────────────────────


def test_a_preflight_is_answered_before_the_token_is_checked(api_client, token):
    """The browser asks permission for the token header without being able to
    send it, so the preflight must not need one."""
    res = api_client.options(
        "/api/derived/evaluate",
        headers={
            "Origin": "http://localhost:5173",
            "Access-Control-Request-Method": "POST",
            "Access-Control-Request-Headers": HEADER,
        },
    )
    assert res.status_code == 200
    assert HEADER.lower() in res.headers["access-control-allow-headers"].lower()


def test_the_refusal_is_readable_by_the_ui(api_client, token):
    """Without the CORS headers the UI sees an opaque network error instead."""
    res = api_client.get("/api/sessions", headers={"Origin": "http://localhost:5173"})
    assert res.status_code == 401
    assert res.headers["access-control-allow-origin"] == "http://localhost:5173"


def test_a_token_header_of_any_bytes_is_refused_not_an_error(token):
    """A header can carry any byte, and the raw value reaches the comparison.
    Checked here rather than over HTTP: the test client's own header encoding
    rejects non-ASCII before a request is built."""
    from auth import token_matches

    assert token_matches("café") is False
    assert token_matches(TOKEN) is True


def test_a_network_client_is_refused_without_a_token_even_as_localhost(monkeypatch):
    """A backend bound to 0.0.0.0 is reached over the LAN while the Host header
    still says localhost, so only the address it answered on gives that away."""
    monkeypatch.delenv("QUICKSCOPE_API_TOKEN", raising=False)
    monkeypatch.delenv("QUICKSCOPE_ALLOWED_HOSTS", raising=False)
    from main import app

    with LocalTestClient(app, base_url="http://192.168.1.50:8000") as c:
        assert c.get("/api/sessions", headers={"Host": "localhost:8000"}).status_code == 401
