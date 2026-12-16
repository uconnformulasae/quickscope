"""The one sync runner for this backend process, and how it finds its client."""

from __future__ import annotations

from typing import Optional

from services import settings_store, sync_loop, sync_state, token_store
from services.sync_client import SyncClient

_runner: Optional[sync_loop.SyncRunner] = None


def make_client(url: str, token: Optional[str]) -> SyncClient:
    """Indirection so tests can swap in a fake server."""
    return SyncClient(url, token)


def server_url() -> str:
    return settings_store.load().get("sync_server_url", "")


def is_configured() -> bool:
    return bool(server_url())


def signed_in_user() -> Optional[dict]:
    """``{"login", "role"}`` when a token is stored for the configured server."""
    state = sync_state.load()
    if state["server"] != server_url() or not token_store.load_token():
        return None                                  # a token only ever goes to the server that issued it
    return state["user"]


def current_client() -> Optional[SyncClient]:
    """A client for the configured server, or None when sync is off or nobody is signed in."""
    url = server_url()
    if not url or signed_in_user() is None:
        return None
    return make_client(url, token_store.load_token())


def start() -> sync_loop.SyncRunner:
    global _runner
    if _runner is None:
        _runner = sync_loop.SyncRunner(current_client, configured=is_configured)
    _runner.start()
    return _runner


def stop() -> None:
    global _runner
    if _runner is not None:
        _runner.stop()
        _runner = None


def request_pass() -> None:
    """Ask for a sync pass soon (after a logger pull or an edit). A no-op if sync isn't running."""
    if _runner is not None:
        _runner.request_pass()


def runner_status() -> Optional[dict]:
    return _runner.status() if _runner is not None else None
