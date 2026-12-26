"""Which browser origins may talk to the local API.

Any web page can reach a backend on localhost, so only the local UI is
trusted: the Vite dev server / Docker UI, ``vite preview``, and the packaged
Electron renderer, which is served from the privileged ``app://quickscope``
scheme (see ``electron/main.cjs``). Ordinary websites can never send that
origin. The trusted set is exact -- host *and* port -- because any other
server on this machine (another dev server, a notebook) can serve a page from
``http://localhost:<its own port>``. ``Origin: null`` is deliberately NOT
trusted -- any site can produce it from a sandboxed iframe.

CORS alone is not enough: a "simple" cross-site POST (e.g. a multipart upload)
is sent without a preflight, and a DNS-rebinding page is same-origin as far as
the browser is concerned. ``LocalOnlyMiddleware`` therefore rejects any request
whose ``Origin`` is not a trusted UI or whose ``Host`` is not this machine.
Set ``QUICKSCOPE_ALLOWED_HOSTS`` (comma-separated hostnames/IPs) to also serve
the API to other machines, e.g. a laptop's LAN address.
"""

from __future__ import annotations

import os
from collections.abc import Iterable

ELECTRON_ORIGIN = "app://quickscope"

# Ports the QuickScope UI is served from: `npm run dev` / the Docker frontend,
# and `vite preview` (see vite.config.ts). The backend's own port is added too,
# so the FastAPI docs page can call the API.
_UI_PORTS = (5173, 4173)
_UI_SCHEMES = ("http", "https")
_LOCAL_UI_HOSTS = ("127.0.0.1", "localhost")


def _extra_hosts() -> frozenset[str]:
    raw = os.environ.get("QUICKSCOPE_ALLOWED_HOSTS", "")
    return frozenset(h.strip().lower().strip("[]") for h in raw.split(",") if h.strip())


def _ui_origins(hosts: Iterable[str]) -> frozenset[str]:
    ports = (*_UI_PORTS, os.environ.get("QUICKSCOPE_PORT", "8000"))
    return frozenset(
        f"{scheme}://{host}:{port}"
        for scheme in _UI_SCHEMES
        for host in hosts
        for port in ports
    )


# Read once at startup: this is what the CORS middleware is configured with,
# so a UI served from an opted-in host can also read the responses.
ALLOWED_ORIGINS = sorted({ELECTRON_ORIGIN, *_ui_origins([*_LOCAL_UI_HOSTS, *_extra_hosts()])})


def is_allowed_origin(origin: str | None) -> bool:
    """True for a trusted UI origin, or when no Origin header was sent.

    Non-browser clients (scripts, tests) send no Origin; browsers always send
    one on WebSocket handshakes, which is what CORS never covers.
    """
    if origin is None:
        return True
    return origin in ALLOWED_ORIGINS


_LOCAL_HOSTS = frozenset({"localhost", "127.0.0.1", "::1"})


def _hostname(host_header: str) -> str:
    """``Host`` header without its port; IPv6 literals lose their brackets."""
    host = host_header.strip().lower()
    if host.startswith("["):
        return host[1:].split("]", 1)[0]
    return host.rsplit(":", 1)[0] if ":" in host else host


def is_allowed_host(host_header: str | None) -> bool:
    """True when the request was addressed to this machine by a trusted name.

    A DNS-rebinding page reaches the backend under the attacker's hostname, so
    the ``Host`` header is the one thing that gives it away.
    """
    if not host_header:
        return False
    name = _hostname(host_header)
    return name in _LOCAL_HOSTS or name in _extra_hosts()


def is_allowed_request_origin(origin: str | None) -> bool:
    """Like :func:`is_allowed_origin`, plus UIs served from an opted-in host."""
    return is_allowed_origin(origin) or origin in _ui_origins(_extra_hosts())


class LocalOnlyMiddleware:
    """Reject HTTP and WebSocket requests with a foreign ``Host`` or ``Origin``."""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] not in ("http", "websocket"):
            await self.app(scope, receive, send)
            return
        headers = {k: v for k, v in scope.get("headers", [])}
        host = headers.get(b"host", b"").decode("latin-1")
        origin = headers[b"origin"].decode("latin-1") if b"origin" in headers else None
        # A request a site made without an Origin -- an <img>, a link, a no-cors
        # GET -- leaves the checks above nothing to match on, but the browser
        # says where it came from. Another server on this machine counts as
        # "same-site", since the port is not part of a site. What stays allowed
        # is the API's own pages (same-origin) and a typed URL ("none"); a
        # non-browser client sends no such header at all.
        site = headers.get(b"sec-fetch-site", b"").decode("latin-1")
        from_a_site = origin is None and site in ("cross-site", "same-site")
        if is_allowed_host(host) and is_allowed_request_origin(origin) and not from_a_site:
            await self.app(scope, receive, send)
            return
        if scope["type"] == "websocket":
            await send({"type": "websocket.close", "code": 1008})
            return
        body = b'{"detail":"Request not allowed from this host or origin"}'
        await send({
            "type": "http.response.start",
            "status": 403,
            "headers": [
                (b"content-type", b"application/json"),
                (b"content-length", str(len(body)).encode()),
            ],
        })
        await send({"type": "http.response.body", "body": body})
