"""Where the sync loop is up to: the server cursor, who is signed in, notices for the user.

Kept in ``sync_state.json`` beside the session index. The API token is *not* here (see
``token_store``).
"""

from __future__ import annotations

import threading

from config import DATA_DIR
from services.json_store import load_json, save_json

STATE_FILE = DATA_DIR / "sync_state.json"
MAX_NOTICES = 50

_lock = threading.Lock()


def _fresh() -> dict:
    return {"cursor": 0, "user": None, "server": None, "notices": [], "last_sync": None}


def _load_unlocked() -> dict:
    stored = load_json(STATE_FILE, lambda data: isinstance(data, dict))
    state = _fresh()
    if not isinstance(stored, dict):
        return state
    cursor = stored.get("cursor")
    if isinstance(cursor, int) and not isinstance(cursor, bool) and cursor >= 0:
        state["cursor"] = cursor
    user = stored.get("user")
    if isinstance(user, dict) and isinstance(user.get("login"), str) and user.get("role") in ("member", "admin"):
        state["user"] = {"login": user["login"], "role": user["role"]}
    notices = stored.get("notices")
    if isinstance(notices, list):
        state["notices"] = [n for n in notices if isinstance(n, str)][-MAX_NOTICES:]
    if isinstance(stored.get("server"), str):
        state["server"] = stored["server"]
    if isinstance(stored.get("last_sync"), str):
        state["last_sync"] = stored["last_sync"]
    return state


def _save_unlocked(state: dict) -> None:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    save_json(STATE_FILE, state)


def load() -> dict:
    with _lock:
        return _load_unlocked()


def save(state: dict) -> None:
    with _lock:
        merged = _fresh()
        merged.update({k: state[k] for k in merged if k in state})
        merged["notices"] = list(merged["notices"])[-MAX_NOTICES:]
        _save_unlocked(merged)


def add_notice(text: str) -> None:
    with _lock:
        state = _load_unlocked()
        if text in state["notices"]:
            return                                      # a problem that persists is said once
        state["notices"] = (state["notices"] + [text])[-MAX_NOTICES:]
        _save_unlocked(state)


def clear_notices() -> None:
    with _lock:
        state = _load_unlocked()
        state["notices"] = []
        _save_unlocked(state)


def reset() -> None:
    """Sign-out: forget the cursor, the user and any notices. Which server the rows came
    from is kept, so signing in to a different one can be told apart."""
    with _lock:
        _save_unlocked({**_fresh(), "server": _load_unlocked()["server"]})
