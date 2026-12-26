"""The per-launch API token.

The desktop shell makes a fresh token for every launch and hands it to the
backend in the environment (``QUICKSCOPE_API_TOKEN``), never on the command
line, where any local process can read it out of the process list. When a
token is configured, every ``/api`` request must present it in the
``X-QuickScope-Token`` header.

Browsers cannot set headers on a WebSocket handshake, so the live socket
carries the token as a WebSocket subprotocol instead. A query parameter would
work too, but URLs end up in access logs and the token would go with them.

With no token configured the API answers only clients that reached it over
loopback, so ``npm run dev``, the test suite and the golden harness need no
setup. A backend the network can reach has to be given a token before it will
answer anything: that is the LAN opt-in in ``QUICKSCOPE_ALLOWED_HOSTS``, and a
non-loopback bind, which ``entry.py`` refuses outright without one.

``/api/health`` stays open, because the desktop shell has to find its backend
before it can authenticate to it and the Docker healthcheck has no token. To
keep an impostor on the port from passing for the backend, health answers a
``nonce`` with an HMAC of it under the token: only the real backend can
produce one (see ``health_proof``).
"""

from __future__ import annotations

import hashlib
import hmac
import ipaddress
import os

TOKEN_HEADER = "x-quickscope-token"

# Sent alongside the token so the handshake still names a real subprotocol for
# the server to select; a browser fails the connection if it offered
# subprotocols and the server picked none.
WS_SUBPROTOCOL = "quickscope"

_UNAUTHENTICATED_REMOTE = (
    "This QuickScope backend is reachable from beyond this machine. "
    "Set QUICKSCOPE_API_TOKEN and send it in the X-QuickScope-Token header."
)
_BAD_TOKEN = "Missing or invalid API token"


def api_token() -> str | None:
    """The configured token, or None when this launch has none."""
    return os.environ.get("QUICKSCOPE_API_TOKEN") or None


def token_matches(presented: str | None) -> bool:
    """Constant-time comparison. Done on bytes, because ``compare_digest``
    raises on a non-ASCII string and a header can carry any byte."""
    token = api_token()
    if token is None or not presented:
        return False
    return hmac.compare_digest(presented.encode("utf-8"), token.encode("utf-8"))


def health_proof(nonce: str) -> str | None:
    """Proof that this server holds the token, for the shell's startup probe.

    A process that grabbed the port first can answer the plain health check
    with anything it likes, but not this.
    """
    token = api_token()
    if token is None:
        return None
    return hmac.new(token.encode(), nonce.encode(), hashlib.sha256).hexdigest()


def offered_subprotocols(header: str | None) -> list[str]:
    """The values of a ``Sec-WebSocket-Protocol`` header, which is a list."""
    return [p.strip() for p in (header or "").split(",") if p.strip()]


def ws_subprotocol(header: str | None) -> str | None:
    """The subprotocol to accept a live socket with, mirroring what was offered."""
    return WS_SUBPROTOCOL if WS_SUBPROTOCOL in offered_subprotocols(header) else None


def _reached_over_loopback(scope) -> bool:
    """True when this connection arrived on a loopback address of this machine.

    ``scope["server"]`` is the local end of the socket, so a backend bound to
    0.0.0.0 can still tell a request that came in over 127.0.0.1 from one that
    came in over the LAN. The client's own address is not usable here: an
    in-process ASGI transport (the test suite) has no network peer.
    """
    server = scope.get("server")
    if not server or not server[0]:
        return False
    try:
        return ipaddress.ip_address(server[0]).is_loopback
    except ValueError:
        return False


def unauthorized_reason(scope) -> str | None:
    """Why this request may not be served, or None when it may be."""
    if api_token() is None:
        if os.environ.get("QUICKSCOPE_ALLOWED_HOSTS", "").strip():
            return _UNAUTHENTICATED_REMOTE
        return None if _reached_over_loopback(scope) else _UNAUTHENTICATED_REMOTE
    headers = {k: v for k, v in scope.get("headers", [])}
    if scope["type"] == "websocket":
        offered = offered_subprotocols(headers.get(b"sec-websocket-protocol", b"").decode("latin-1"))
        return None if any(token_matches(p) for p in offered) else _BAD_TOKEN
    presented = headers.get(TOKEN_HEADER.encode(), b"").decode("latin-1")
    return None if token_matches(presented) else _BAD_TOKEN


class TokenMiddleware:
    """Require the launch token on every ``/api`` request but the health check.

    Sits inside the CORS middleware, so a preflight is answered before the
    token is looked at and a 401 still carries the headers that let the browser
    read it.
    """

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] not in ("http", "websocket") or not _guarded(scope.get("path", "")):
            await self.app(scope, receive, send)
            return
        reason = unauthorized_reason(scope)
        if reason is None:
            await self.app(scope, receive, send)
            return
        if scope["type"] == "websocket":
            await send({"type": "websocket.close", "code": 1008})
            return
        body = f'{{"detail":"{reason}"}}'.encode()
        await send({
            "type": "http.response.start",
            "status": 401,
            "headers": [
                (b"content-type", b"application/json"),
                (b"content-length", str(len(body)).encode()),
            ],
        })
        await send({"type": "http.response.body", "body": body})


def _guarded(path: str) -> bool:
    return path.startswith("/api") and path != "/api/health"
