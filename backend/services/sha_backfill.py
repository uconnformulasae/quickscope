"""One-time hashing of sessions that existed before sync.

Every row needs a ``sha256`` (its identity on the team server). Rows with a file are
hashed once in the background; rows whose file is gone are left alone. Two rows with
the same hash are the same session: the older stays, the newer row and its file go.
"""

from __future__ import annotations

import logging
import threading
from pathlib import Path

from services import session_store
from services.file_hash import sha256_file
from services.session_cache import session_cache

logger = logging.getLogger(__name__)

_done = threading.Event()


def backfill_done() -> bool:
    return _done.is_set()


def wait_done(timeout: float | None = None) -> bool:
    return _done.wait(timeout)


def run_backfill() -> dict:
    """Hash rows that lack ``sha256`` and merge identical ones. Returns counts."""
    counts = {"hashed": 0, "merged": 0, "missing": 0}
    for row in session_store.list_sessions():
        if row.get("sha256"):
            continue
        path = session_store.resolve_session_path(row)
        if path is None:
            counts["missing"] += 1
            continue
        try:
            digest = sha256_file(path)
        except OSError as exc:
            logger.warning("sha256 backfill: could not read %s: %s", path, exc)
            continue
        if session_store.update_session(row["id"], sha256=digest) is not None:
            counts["hashed"] += 1
    counts["merged"] = _merge_duplicates()
    return counts


def _merge_duplicates() -> int:
    by_hash: dict[str, list[dict]] = {}
    for row in session_store.list_sessions():
        if row.get("sha256"):
            by_hash.setdefault(row["sha256"], []).append(row)
    merged = 0
    for digest, rows in by_hash.items():
        if len(rows) < 2:
            continue
        rows.sort(key=lambda r: r.get("created_at") or "")
        # Keep the team's row if there is one, else the oldest that still has its file.
        keep = next(
            (r for r in rows if r.get("remote_rev") is not None),
            next((r for r in rows if session_store.resolve_session_path(r)), rows[0]),
        )
        extras = [r for r in rows if r is not keep]
        keep_path = session_store.resolve_session_path(keep)
        if keep_path is None:
            keep_path = next(filter(None, map(session_store.resolve_session_path, extras)), None)
            if keep_path is not None:
                session_store.attach_file(keep["id"], keep_path)
        if keep.get("remote_rev") is None and any(r.get("upload_requested") for r in extras):
            session_store.update_session(keep["id"], upload_requested=True)
        for extra in extras:
            path = session_store.resolve_session_path(extra)
            logger.warning(
                "sha256 backfill: %s and %s are the same file; keeping %s",
                keep.get("filename"), extra.get("filename"), keep.get("filename"),
            )
            session_cache.evict(extra["id"])
            session_store.delete_session(extra["id"])
            if path is not None and keep_path is not None and _is_spare_copy(path, keep_path, digest):
                path.unlink(missing_ok=True)
            merged += 1
    return merged


def _is_spare_copy(path: Path, kept: Path, digest: str) -> bool:
    """True only if ``path`` is a second file and ``kept`` really holds the same bytes."""
    if _same_file(path, kept):
        return False
    try:
        return sha256_file(path) == digest and sha256_file(kept) == digest
    except OSError:
        return False


def _same_file(a: Path, b: Path) -> bool:
    try:
        return a.resolve() == b.resolve()
    except OSError:
        return a == b


def start_backfill_thread() -> threading.Event:
    """Run the backfill in the background; the returned event is set when it is finished."""
    global _done
    _done = done = threading.Event()

    def run() -> None:
        try:
            run_backfill()
        except Exception:
            logger.exception("sha256 backfill failed")
        finally:
            done.set()

    threading.Thread(target=run, name="sha-backfill", daemon=True).start()
    return done
