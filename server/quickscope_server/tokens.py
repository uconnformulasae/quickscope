"""API tokens: 32 random bytes, stored only as their SHA-256."""

from __future__ import annotations

import hashlib
import secrets
import uuid
from dataclasses import dataclass
from datetime import datetime, timedelta
from typing import Optional

from sqlalchemy import Connection, insert, select

from quickscope_server import models


@dataclass(frozen=True)
class User:
    id: uuid.UUID
    github_login: str
    role: str


def _hash(raw: str) -> bytes:
    return hashlib.sha256(raw.encode()).digest()


def issue_token(conn: Connection, user_id: uuid.UUID, now: datetime, ttl_days: int) -> tuple[str, datetime]:
    """A new token for ``user_id``. Returns the raw token (shown once) and its expiry."""
    raw = secrets.token_urlsafe(32)
    expires_at = now + timedelta(days=ttl_days)
    conn.execute(insert(models.api_tokens).values(
        id=uuid.uuid4(), user_id=user_id, token_hash=_hash(raw), created_at=now, expires_at=expires_at,
    ))
    return raw, expires_at


def verify_token(conn: Connection, raw: str, now: datetime) -> Optional[User]:
    """The user a token belongs to, or None if it is unknown, expired, revoked, or the user is disabled."""
    row = conn.execute(
        select(models.users.c.id, models.users.c.github_login, models.users.c.role)
        .select_from(models.api_tokens.join(models.users, models.users.c.id == models.api_tokens.c.user_id))
        .where(
            models.api_tokens.c.token_hash == _hash(raw),
            models.api_tokens.c.expires_at > now,
            models.api_tokens.c.revoked_at.is_(None),
            models.users.c.disabled_at.is_(None),
        )
    ).first()
    return User(id=row.id, github_login=row.github_login, role=row.role) if row else None
