"""Session metadata, tombstones, and the change feed that laptops sync from."""

from __future__ import annotations

from datetime import datetime
from typing import Any, Literal, Optional

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel, ConfigDict, Field, field_validator
from sqlalchemy import Connection, func, insert, select, update
from sqlalchemy.exc import IntegrityError

from quickscope_server import models
from quickscope_server.auth import current_user, require_admin
from quickscope_server.blob_routes import checked_sha
from quickscope_server.db import next_rev
from quickscope_server.tokens import User

router = APIRouter(prefix="/v1")

METADATA_FIELDS = (
    "filename", "track_name", "driver_name", "vehicle_name",
    "recorded_at", "duration_s", "lap_count", "notes", "event_type", "weather",
)

EventType = Literal["Endurance", "Autocross", "Acceleration", "Skidpad", "Testing", "Other"]
Weather = Literal["Dry", "Damp", "Wet", ""]
REQUIRED_DETAILS = ("event_type", "track_name", "driver_name")   # set on every upload; never cleared


def _wall_clock(value: Optional[datetime]) -> Optional[datetime]:
    """The logger's time as written; a zone, if one was sent, is dropped, never converted."""
    return value.replace(tzinfo=None) if value is not None else None


class SessionPatch(BaseModel):
    """Any subset of the editable fields. Nullable ones may be cleared with null."""

    model_config = ConfigDict(extra="forbid")

    # Defaults are never used: only the fields the client sent are applied (``exclude_unset``),
    # which is how "not sent" differs from an explicit null.
    filename: str = Field(default="", min_length=1, max_length=255)
    track_name: str = Field(default="", max_length=200)
    driver_name: str = Field(default="", max_length=200)
    vehicle_name: str = Field(default="", max_length=200)
    recorded_at: Optional[datetime] = None
    duration_s: Optional[float] = Field(default=None, ge=0)
    lap_count: Optional[int] = Field(default=None, ge=0)
    notes: str = Field(default="", max_length=10_000)
    # Blank is allowed in a PATCH body type only so the explicit check below can name the field.
    event_type: EventType | Literal[""] = ""
    weather: Weather = ""

    _strip_zone = field_validator("recorded_at")(_wall_clock)


class SessionPut(SessionPatch):
    """Creating a session: the filename and size are required, the rest default to blank."""

    size_bytes: int = Field(gt=0)
    filename: str = Field(min_length=1, max_length=255)
    event_type: EventType
    track_name: str = Field(max_length=200, pattern=r"\S")
    driver_name: str = Field(max_length=200, pattern=r"\S")


def _row_json(row: Any) -> dict:
    def iso(value: Optional[datetime]) -> Optional[str]:
        return value.isoformat() if value is not None else None

    return {
        "sha256": row["sha256"],
        "size_bytes": row["size_bytes"],
        "filename": row["filename"],
        "track_name": row["track_name"],
        "driver_name": row["driver_name"],
        "vehicle_name": row["vehicle_name"],
        "recorded_at": iso(row["recorded_at"]),
        "duration_s": row["duration_s"],
        "lap_count": row["lap_count"],
        "notes": row["notes"],
        "event_type": row["event_type"],
        "weather": row["weather"],
        "uploaded_by": row["uploaded_by_login"],
        "created_at": iso(row["created_at"]),
        "updated_at": iso(row["updated_at"]),
        "deleted_at": iso(row["deleted_at"]),
        "rev": row["rev"],
    }


def _select_with_login():
    return select(models.sessions, models.users.c.netid.label("uploaded_by_login")).select_from(
        models.sessions.join(models.users, models.users.c.id == models.sessions.c.uploaded_by)
    )


def _get(conn: Connection, sha256: str, *, lock: bool = False):
    q = _select_with_login().where(models.sessions.c.sha256 == sha256)
    if lock:
        q = q.with_for_update(of=models.sessions)
    return conn.execute(q).mappings().first()


@router.put("/sessions/{sha256}")
async def put_session(sha256: str, body: SessionPut, request: Request, user: User = Depends(current_user)) -> dict:
    """Create the row for an uploaded file. An existing row is returned unchanged."""
    sha256 = checked_sha(sha256)
    engine = request.app.state.engine

    def existing() -> Optional[dict]:
        with engine.connect() as conn:
            row = _get(conn, sha256)
            return _row_json(row) if row else None

    found = await run_in_threadpool(existing)
    if found is not None:
        return found
    if not await run_in_threadpool(request.app.state.blob_store.exists, sha256):
        raise HTTPException(409, "blob_missing")

    def create() -> dict:
        try:
            with engine.begin() as conn:
                rev = next_rev(conn)
                conn.execute(insert(models.sessions).values(
                    sha256=sha256, uploaded_by=user.id, rev=rev,
                    size_bytes=body.size_bytes, **body.model_dump(include=set(METADATA_FIELDS)),
                ))
        except IntegrityError:
            pass  # another laptop created it first: adopt their row
        with engine.connect() as conn:
            return _row_json(_get(conn, sha256))

    return await run_in_threadpool(create)


@router.patch("/sessions/{sha256}")
async def patch_session(sha256: str, body: SessionPatch, request: Request, user: User = Depends(current_user)) -> dict:
    """Edit a session's details: its uploader or an admin only."""
    sha256 = checked_sha(sha256)
    changes = body.model_dump(exclude_unset=True)
    for key in ("filename", "track_name", "driver_name", "vehicle_name", "notes", "event_type", "weather"):
        if key in changes and changes[key] is None:
            raise HTTPException(422, f"{key} cannot be null")
    for key in REQUIRED_DETAILS:
        if key in changes and not changes[key].strip():
            raise HTTPException(422, f"{key} is required")
    engine = request.app.state.engine

    def apply() -> dict:
        with engine.begin() as conn:
            row = _get(conn, sha256, lock=True)
            if row is None:
                raise HTTPException(404, "not_found")
            if row["deleted_at"] is not None:
                raise HTTPException(409, "deleted")
            if row["uploaded_by"] != user.id and user.role != "admin":
                raise HTTPException(403, "not_owner")
            changed = {k: v for k, v in changes.items() if row[k] != v}
            if changed:
                conn.execute(update(models.sessions).where(models.sessions.c.sha256 == sha256).values(
                    **changed, updated_at=func.now(), rev=next_rev(conn)))
                row = _get(conn, sha256)
            return _row_json(row)

    return await run_in_threadpool(apply)


@router.delete("/sessions/{sha256}")
async def delete_session(sha256: str, request: Request, _admin: User = Depends(require_admin)) -> dict:
    """Soft delete for the whole team (admins only). Laptops keep their own files."""
    sha256 = checked_sha(sha256)
    engine = request.app.state.engine

    def apply() -> dict:
        with engine.begin() as conn:
            row = _get(conn, sha256, lock=True)
            if row is None:
                raise HTTPException(404, "not_found")
            if row["deleted_at"] is None:
                conn.execute(update(models.sessions).where(models.sessions.c.sha256 == sha256).values(
                    deleted_at=func.now(), updated_at=func.now(), rev=next_rev(conn)))
                row = _get(conn, sha256)
            return _row_json(row)

    return await run_in_threadpool(apply)


@router.post("/sessions/{sha256}/restore")
async def restore_session(sha256: str, request: Request, _admin: User = Depends(require_admin)) -> dict:
    sha256 = checked_sha(sha256)
    engine = request.app.state.engine
    store = request.app.state.blob_store

    def apply() -> dict:
        with engine.begin() as conn:
            row = _get(conn, sha256, lock=True)
            if row is None:
                raise HTTPException(404, "not_found")
            if row["deleted_at"] is None:
                return _row_json(row)
            if not store.exists(sha256):
                raise HTTPException(410, "blob_gone")
            conn.execute(update(models.sessions).where(models.sessions.c.sha256 == sha256).values(
                deleted_at=None, updated_at=func.now(), rev=next_rev(conn)))
            return _row_json(_get(conn, sha256))

    return await run_in_threadpool(apply)


@router.get("/sessions/deleted")
async def deleted_sessions(request: Request, _admin: User = Depends(require_admin)) -> dict:
    """Every deleted session, newest delete first, for an admin to restore from.
    ``restorable`` is false once clean-up has removed the file."""
    engine = request.app.state.engine
    store = request.app.state.blob_store

    def read() -> dict:
        with engine.connect() as conn:
            rows = conn.execute(
                _select_with_login().where(models.sessions.c.deleted_at.is_not(None))
                .order_by(models.sessions.c.rev.desc())
            ).mappings().all()
        return {"sessions": [{**_row_json(r), "restorable": store.exists(r["sha256"])} for r in rows]}

    return await run_in_threadpool(read)


@router.get("/changes")
async def changes(
    request: Request,
    since: int = Query(0, ge=0),
    limit: int = Query(500, ge=1, le=500),
    _user: User = Depends(current_user),
) -> dict:
    """Rows with a ``rev`` above ``since``, in ``rev`` order, tombstones included."""
    engine = request.app.state.engine

    def read() -> dict:
        with engine.connect() as conn:
            rows = conn.execute(
                _select_with_login().where(models.sessions.c.rev > since)
                .order_by(models.sessions.c.rev).limit(limit + 1)
            ).mappings().all()
        more = len(rows) > limit
        page = [_row_json(r) for r in rows[:limit]]
        return {"changes": page, "next_since": page[-1]["rev"] if page else since, "more": more}

    return await run_in_threadpool(read)
