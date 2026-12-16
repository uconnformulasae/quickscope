"""Sign-in with a UConn NetID (CAS), seen from the laptop.

The person logs in at UConn's page, and CAS sends their browser back to *this laptop*
(``http://localhost:<port>/api/sync/cas/callback?state=...``) with a one-time ticket. The ticket
goes to the team server, which asks CAS whose it is. ``state`` ties the callback to a sign-in this
laptop started, so a web page cannot push someone else's ticket in.

Pending sign-ins live in memory only: one lost on a restart simply has to be started again.
"""

from __future__ import annotations

import os
import secrets
import threading
import time
from dataclasses import dataclass
from typing import Optional
from urllib.parse import quote

LIFETIME_S = 600
MAX_PENDING = 20
POLL_INTERVAL_S = 2
CALLBACK_PATH = "/api/sync/cas/callback"
_EXPIRED = {"status": "error", "error": "The sign-in expired. Start again."}


@dataclass
class _Login:
    service: str
    created: float
    claimed: bool = False
    result: Optional[dict] = None


_lock = threading.Lock()
_logins: dict[str, _Login] = {}


def _now() -> float:
    return time.monotonic()


def _purge_unlocked() -> None:
    cutoff = _now() - LIFETIME_S
    for state in [s for s, login in _logins.items() if login.created <= cutoff]:
        del _logins[state]


def reset() -> None:
    with _lock:
        _logins.clear()


def own_port(fallback: Optional[int]) -> int:
    """The port this backend listens on (the desktop app picks a free one at launch)."""
    raw = os.environ.get("QUICKSCOPE_PORT", "")
    return int(raw) if raw.isdigit() else (fallback or 8000)


def is_https(url: object) -> bool:
    return isinstance(url, str) and url.startswith("https://") and len(url) > len("https://")


def start(cas_server_url: str, port: int) -> dict:
    """Begin a sign-in: the address to open in the browser, and the ``state`` to poll with."""
    state = secrets.token_urlsafe(32)
    service = f"http://localhost:{port}{CALLBACK_PATH}?state={state}"
    with _lock:
        _purge_unlocked()
        while len(_logins) >= MAX_PENDING:
            del _logins[min(_logins, key=lambda s: _logins[s].created)]
        _logins[state] = _Login(service=service, created=_now())
    return {
        "state": state,
        "login_url": f"{cas_server_url.rstrip('/')}/login?service={quote(service, safe='')}",
        "expires_in": LIFETIME_S,
        "interval": POLL_INTERVAL_S,
    }


def claim(state: str) -> Optional[str]:
    """The service address for a sign-in this laptop started and that has not been used yet.
    A state can be claimed once, so a ticket is never exchanged twice."""
    with _lock:
        _purge_unlocked()
        login = _logins.get(state)
        if login is None or login.claimed:
            return None
        login.claimed = True
        return login.service


def finish(state: str, result: dict) -> None:
    with _lock:
        login = _logins.get(state)
        if login is not None:
            login.result = result


def poll(state: str) -> dict:
    """``pending``, or the result of the sign-in (given once), or an error if it expired."""
    with _lock:
        _purge_unlocked()
        login = _logins.get(state)
        if login is None:
            return dict(_EXPIRED)
        if login.result is None:
            return {"status": "pending", "interval": POLL_INTERVAL_S}
        del _logins[state]
        return login.result
