"""Table definitions. ``migrations/versions/0001_initial.py`` is written by hand to match."""

from __future__ import annotations

from sqlalchemy import (
    BigInteger, CheckConstraint, Column, DateTime, Float, ForeignKey, Identity, Index, Integer,
    LargeBinary, MetaData, String, Table, Text, text,
)
from sqlalchemy.dialects.postgresql import JSONB, UUID

metadata = MetaData()

users = Table(
    "users",
    metadata,
    Column("id", UUID(as_uuid=True), primary_key=True),
    Column("netid", Text, nullable=False, unique=True),
    Column("role", Text, nullable=False),
    Column("disabled_at", DateTime(timezone=True), nullable=True),
    CheckConstraint("role in ('member', 'admin')", name="users_role_check"),
)

api_tokens = Table(
    "api_tokens",
    metadata,
    Column("id", UUID(as_uuid=True), primary_key=True),
    Column("user_id", UUID(as_uuid=True), ForeignKey("users.id"), nullable=False),
    Column("token_hash", LargeBinary, nullable=False, unique=True),
    Column("created_at", DateTime(timezone=True), nullable=False, server_default=text("now()")),
    Column("expires_at", DateTime(timezone=True), nullable=False),
    Column("revoked_at", DateTime(timezone=True), nullable=True),
)

# ``recorded_at`` is the logger's wall-clock time with no zone, exactly as laptops show it.
sessions = Table(
    "sessions",
    metadata,
    Column("sha256", String(64), primary_key=True),
    Column("size_bytes", BigInteger, nullable=False),
    Column("filename", Text, nullable=False),
    Column("track_name", Text, nullable=False, server_default=""),
    Column("driver_name", Text, nullable=False, server_default=""),
    Column("vehicle_name", Text, nullable=False, server_default=""),
    Column("recorded_at", DateTime(timezone=False), nullable=True),
    Column("duration_s", Float, nullable=True),
    Column("lap_count", Integer, nullable=True),
    Column("notes", Text, nullable=False, server_default=""),
    Column("event_type", Text, nullable=False, server_default=""),
    Column("weather", Text, nullable=False, server_default=""),
    Column("uploaded_by", UUID(as_uuid=True), ForeignKey("users.id"), nullable=False),
    Column("created_at", DateTime(timezone=True), nullable=False, server_default=text("now()")),
    Column("updated_at", DateTime(timezone=True), nullable=False, server_default=text("now()")),
    Column("deleted_at", DateTime(timezone=True), nullable=True),
    Column("rev", BigInteger, nullable=False),
)
Index("sessions_rev", sessions.c.rev)

# The team log. No link to ``sessions``: it keeps the file name as it was at the time.
activity = Table(
    "activity",
    metadata,
    Column("id", BigInteger, Identity(), primary_key=True),
    Column("at", DateTime(timezone=True), nullable=False, server_default=text("now()")),
    Column("user_id", UUID(as_uuid=True), ForeignKey("users.id"), nullable=False),
    Column("action", Text, nullable=False),
    Column("sha256", String(64), nullable=False),
    Column("filename", Text, nullable=False, server_default=""),
    Column("changes", JSONB, nullable=True),
    CheckConstraint("action in ('uploaded', 'edited', 'deleted', 'restored', 'downloaded')",
                    name="activity_action_check"),
)

rev_counter = Table(
    "rev_counter",
    metadata,
    Column("value", BigInteger, nullable=False),
)
