"""Garbage collection of session files: ``python -m quickscope_server.gc`` (run daily).

Deleted sessions keep their file for 30 days so a mistaken delete can be undone.
A file with no session row for more than a day was left by an upload that stopped
between its two calls. Session rows (tombstones) are never removed.
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone

from sqlalchemy import Engine, select

from quickscope_server import models
from quickscope_server.blobs import BlobStore

DELETED_GRACE = timedelta(days=30)
ORPHAN_GRACE = timedelta(days=1)


def run_gc(engine: Engine, blob_store: BlobStore, now: datetime) -> dict:
    """Delete expired blobs. Returns how many of each kind were removed."""
    with engine.connect() as conn:
        known = set(conn.execute(select(models.sessions.c.sha256)).scalars())
        expired = list(conn.execute(
            select(models.sessions.c.sha256).where(
                models.sessions.c.deleted_at.is_not(None),
                models.sessions.c.deleted_at < now - DELETED_GRACE,
            )
        ).scalars())

    deleted_session_blobs = 0
    for sha in expired:
        if blob_store.exists(sha):
            blob_store.delete(sha)
            deleted_session_blobs += 1

    orphan_blobs = 0
    for sha, modified in list(blob_store.list_blobs()):
        if sha not in known and modified < now - ORPHAN_GRACE:
            blob_store.delete(sha)
            orphan_blobs += 1
    return {"deleted_session_blobs": deleted_session_blobs, "orphan_blobs": orphan_blobs}


def main() -> int:
    from quickscope_server.blobs import make_blob_store
    from quickscope_server.config import load_settings
    from quickscope_server.db import make_engine

    settings = load_settings()
    result = run_gc(make_engine(settings.database_url), make_blob_store(settings), datetime.now(timezone.utc))
    print(result)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
