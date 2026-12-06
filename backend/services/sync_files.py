"""Downloading a session's file from the team server when someone opens it.

The server hands out a presigned link to the file store. The download goes to
``<sha256>.part`` so an interrupted one can continue where it stopped (a ``Range``
request); the finished file is checked against the session's SHA-256 before it is moved
into place, and a mismatch is discarded and retried once.
"""

from __future__ import annotations

import logging
import os
import threading
from pathlib import Path
from typing import Optional, Protocol

import httpx

from services import session_store
from services.file_hash import sha256_file

logger = logging.getLogger(__name__)


class DownloadError(Exception):
    """The file could not be fetched; the message is safe to show the user."""


class _Team(Protocol):
    def blob_url(self, sha: str) -> str: ...


def _fetch_into(http: httpx.Client, url: str, part: Path, *, _restarted: bool = False) -> None:
    offset = part.stat().st_size if part.exists() else 0
    headers = {"Range": f"bytes={offset}-"} if offset else {}
    try:
        with http.stream("GET", url, headers=headers) as res:
            if res.status_code == 416:                       # the part is longer than the file: it is not ours
                part.unlink(missing_ok=True)
                if _restarted:
                    raise DownloadError("The file store could not serve this file. Try again later.")
                return _fetch_into(http, url, part, _restarted=True)
            if res.status_code == 206:
                mode = "ab"
            elif res.status_code == 200:
                mode = "wb"                                  # no Range support: start again from byte 0
            else:
                raise DownloadError(f"The file store refused the download (error {res.status_code}).")
            with open(part, mode) as out:
                # No chunk size: each piece is written as it arrives, so an interrupted
                # download keeps everything received (and Range resumes from there).
                for chunk in res.iter_bytes():
                    out.write(chunk)
    except httpx.HTTPError as exc:
        raise DownloadError(
            "The download was interrupted. Check your connection and open the session again to continue."
        ) from exc


_guard = threading.Lock()
_locks: dict[str, threading.Lock] = {}        # one download at a time per file hash
_place_lock = threading.Lock()                # choosing a free name and taking it is one step


def _lock_for(sha: str) -> threading.Lock:
    with _guard:
        return _locks.setdefault(sha, threading.Lock())


def adopt_local_copy(session_id: str) -> Optional[Path]:
    """A team session whose file is already on disk but not linked to its row (say the
    session index was reset): reuse it if no other row uses it and the bytes match."""
    row = session_store.get_session(session_id)
    if row is None or row.get("remote_rev") is None or not row.get("sha256"):
        return None
    try:
        path = session_store.session_file_path(row["filename"])
        if not path.is_file() or sha256_file(path) != row["sha256"]:
            return None
    except (OSError, ValueError):
        return None
    if any(s["id"] != session_id and session_store.resolve_session_path(s) == path
           for s in session_store.list_sessions()):
        return None
    session_store.attach_file(session_id, path)
    return path


def download_session(session_id: str, client: _Team, http: Optional[httpx.Client] = None) -> Path:
    """Make sure the session's file is on this laptop and return its path."""
    row = session_store.get_session(session_id)
    if row is None:
        raise DownloadError("Session not found")
    with _lock_for(row.get("sha256") or session_id):
        return _download(session_id, client, http)


def _download(session_id: str, client: _Team, http: Optional[httpx.Client]) -> Path:
    row = session_store.get_session(session_id)
    if row is None:
        raise DownloadError("Session not found")
    existing = session_store.resolve_session_path(row)
    if existing is not None:
        return existing
    sha = row.get("sha256")
    if not sha:
        raise DownloadError("This session has no file hash, so it can't be downloaded.")

    url = client.blob_url(sha)          # sync errors (offline, signed out) propagate to the caller
    http = http or httpx.Client(timeout=httpx.Timeout(connect=10, read=60, write=30, pool=10), follow_redirects=True)
    part = session_store.session_file_path(sha + ".part")      # names are shared between sessions; hashes aren't
    for attempt in (1, 2):
        _fetch_into(http, url, part)
        if sha256_file(part) == sha:
            break
        part.unlink(missing_ok=True)
        logger.warning("Download of %s did not match its hash (attempt %d)", row["filename"], attempt)
    else:
        raise DownloadError("The downloaded file did not match its fingerprint, so it was discarded. Try again.")

    with _place_lock:
        final = session_store.session_file_path(session_store.unique_filename(row["filename"]))
        os.replace(part, final)
        session_store.attach_file(session_id, final)
    return final
