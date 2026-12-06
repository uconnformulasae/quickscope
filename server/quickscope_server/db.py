"""Engine creation, programmatic Alembic migrations, and the sync cursor."""

from __future__ import annotations

from pathlib import Path

from alembic import command
from alembic.config import Config
from sqlalchemy import Connection, Engine, create_engine, text

MIGRATIONS_DIR = Path(__file__).resolve().parent / "migrations"


def make_engine(url: str) -> Engine:
    return create_engine(url, future=True, pool_pre_ping=True)


def run_migrations(engine: Engine) -> None:
    """Bring the database to the latest revision."""
    cfg = Config()
    cfg.set_main_option("script_location", str(MIGRATIONS_DIR))
    with engine.begin() as conn:
        cfg.attributes["connection"] = conn
        command.upgrade(cfg, "head")


def next_rev(conn: Connection) -> int:
    """The next sync revision, taken inside the caller's write transaction.

    The update locks the counter's single row until commit, so writers commit in
    ``rev`` order. A client that has read up to N can therefore never miss a lower
    ``rev`` that commits later (a plain sequence cannot promise that).
    """
    return int(conn.execute(text("update rev_counter set value = value + 1 returning value")).scalar_one())
