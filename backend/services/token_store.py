"""The team server API token, kept out of ``settings.json``.

Stored in the operating system's credential store (``keyring``). Where none exists
(a headless Linux box) it falls back to a ``0600`` file in the data directory, with a
warning. The frontend never sees the token.
"""

from __future__ import annotations

import logging
import os

from config import DATA_DIR

logger = logging.getLogger(__name__)

SERVICE = "quickscope-sync"
USERNAME = "api-token"
TOKEN_FILE = DATA_DIR / "sync_token"


def _keyring_backend():  # noqa: ANN202
    """The keyring object to use, or None when this machine has no real credential store."""
    try:
        import keyring

        backend = keyring.get_keyring()
        if getattr(backend, "priority", 0) <= 0:
            return None
        return keyring
    except Exception:
        return None


def save_token(token: str) -> None:
    token = token.strip()
    if not token:
        raise ValueError("token is empty")
    backend = _keyring_backend()
    if backend is not None:
        try:
            backend.set_password(SERVICE, USERNAME, token)
            TOKEN_FILE.unlink(missing_ok=True)
            return
        except Exception:
            logger.warning("keyring refused the sync token; falling back to a protected file", exc_info=True)
    else:
        logger.warning("No keyring is available on this machine; keeping the sync token in a 0600 file")
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    fd = os.open(TOKEN_FILE, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        f.write(token)
    try:
        os.chmod(TOKEN_FILE, 0o600)  # the mode above only applies to a newly created file
    except OSError:
        pass


def load_token() -> str | None:
    backend = _keyring_backend()
    if backend is not None:
        try:
            value = backend.get_password(SERVICE, USERNAME)
            if value:
                return value
        except Exception:
            logger.warning("keyring could not be read; trying the token file", exc_info=True)
    try:
        value = TOKEN_FILE.read_text().strip()
    except OSError:
        return None
    return value or None


def clear_token() -> None:
    backend = _keyring_backend()
    if backend is not None:
        try:
            backend.delete_password(SERVICE, USERNAME)
        except Exception:
            pass  # nothing stored, or the keyring is unavailable
    TOKEN_FILE.unlink(missing_ok=True)
