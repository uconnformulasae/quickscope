"""The team log: written beside each change, read by admins."""

from __future__ import annotations

from datetime import datetime
from typing import Optional

from fastapi import APIRouter, Depends, Query, Request
from fastapi.concurrency import run_in_threadpool
from sqlalchemy import Connection, insert, select

from quickscope_server import models
from quickscope_server.auth import require_admin
from quickscope_server.tokens import User

router = APIRouter(prefix="/v1")

PAGE_SIZE = 100


def _plain(value):  # noqa: ANN001, ANN202
    return value.isoformat() if isinstance(value, datetime) else value


def record(
    conn: Connection, user: User, action: str, sha256: str, filename: str, changes: Optional[dict] = None,
) -> None:
    """Add one entry, inside the caller's transaction so it can't disagree with the change."""
    if changes is not None:
        changes = {field: [_plain(v) for v in pair] for field, pair in changes.items()}
    values = dict(user_id=user.id, action=action, sha256=sha256, filename=filename)
    if changes is not None:                      # left out, the column is SQL NULL (not JSON null)
        values["changes"] = changes
    conn.execute(insert(models.activity).values(**values))


@router.get("/activity")
async def activity_log(
    request: Request,
    before: Optional[int] = Query(None, ge=1),
    _admin: User = Depends(require_admin),
) -> dict:
    """Newest first, ``PAGE_SIZE`` at a time; ``before`` is the last id of the previous page."""
    engine = request.app.state.engine

    def read() -> dict:
        table = models.activity
        q = select(table, models.users.c.netid).select_from(
            table.join(models.users, models.users.c.id == table.c.user_id)
        ).order_by(table.c.id.desc()).limit(PAGE_SIZE + 1)
        if before is not None:
            q = q.where(table.c.id < before)
        with engine.connect() as conn:
            rows = conn.execute(q).mappings().all()
        return {
            "entries": [{
                "id": r["id"], "at": r["at"].isoformat(), "user": r["netid"], "action": r["action"],
                "sha256": r["sha256"], "filename": r["filename"], "changes": r["changes"],
            } for r in rows[:PAGE_SIZE]],
            "more": len(rows) > PAGE_SIZE,
        }

    return await run_in_threadpool(read)
