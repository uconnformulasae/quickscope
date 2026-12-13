import random
import threading
import time
import uuid
from datetime import datetime, timezone

import pytest
from sqlalchemy import inspect, insert, select, text
from sqlalchemy.exc import IntegrityError

from quickscope_server import models
from quickscope_server.db import next_rev, run_migrations

SHA = "a" * 64


def make_user(conn, login="pat", role="member"):
    uid = uuid.uuid4()
    conn.execute(insert(models.users).values(id=uid, netid=login, role=role))
    return uid


def make_session(conn, uid, sha=SHA, rev=1, **over):
    row = dict(sha256=sha, size_bytes=10, filename="run.xrk", uploaded_by=uid, rev=rev)
    row.update(over)
    conn.execute(insert(models.sessions).values(**row))


def test_upgrade_creates_tables_and_one_counter_row(engine):
    names = set(inspect(engine).get_table_names())
    assert {"users", "api_tokens", "sessions", "rev_counter", "activity"} <= names
    with engine.connect() as c:
        assert c.execute(text("select count(*), min(value) from rev_counter")).one() == (1, 0)


def test_upgrade_is_idempotent(engine):
    run_migrations(engine)
    with engine.connect() as c:
        assert c.execute(text("select count(*) from rev_counter")).scalar() == 1


def test_role_check_rejects_unknown_role(engine):
    with pytest.raises(IntegrityError):
        with engine.begin() as c:
            make_user(c, role="lead")


def test_netid_is_unique(engine):
    with engine.begin() as c:
        make_user(c, "pat")
    with pytest.raises(IntegrityError):
        with engine.begin() as c:
            make_user(c, "pat")


def test_token_hash_is_unique(engine):
    with engine.begin() as c:
        uid = make_user(c)
        row = dict(user_id=uid, token_hash=b"\x01" * 32, expires_at=datetime.now(timezone.utc))
        c.execute(insert(models.api_tokens).values(id=uuid.uuid4(), **row))
    with pytest.raises(IntegrityError):
        with engine.begin() as c:
            c.execute(insert(models.api_tokens).values(id=uuid.uuid4(), **row))


def test_session_defaults_and_sha_key(engine):
    with engine.begin() as c:
        make_session(c, make_user(c))
    with engine.connect() as c:
        row = c.execute(select(models.sessions)).mappings().one()
    assert (row["track_name"], row["driver_name"], row["vehicle_name"], row["notes"]) == ("", "", "", "")
    assert row["deleted_at"] is None and row["created_at"] is not None
    with pytest.raises(IntegrityError):
        with engine.begin() as c:
            make_session(c, row["uploaded_by"], rev=2)  # same sha256


def test_recorded_at_has_no_time_zone(engine):
    wall = datetime(2026, 10, 9, 20, 17, 51)
    with engine.begin() as c:
        make_session(c, make_user(c), recorded_at=wall)
    with engine.connect() as c:
        got = c.execute(select(models.sessions.c.recorded_at)).scalar()
    assert got == wall and got.tzinfo is None


def test_next_rev_increments_by_one(engine):
    with engine.begin() as c:
        assert [next_rev(c), next_rev(c), next_rev(c)] == [1, 2, 3]
    with engine.begin() as c:
        assert next_rev(c) == 4


def test_a_rolled_back_transaction_does_not_burn_a_rev(engine):
    with pytest.raises(RuntimeError):
        with engine.begin() as c:
            next_rev(c)
            raise RuntimeError("fail")
    with engine.begin() as c:
        assert next_rev(c) == 1


def test_next_rev_is_serialised_under_concurrency(engine):
    with engine.begin() as c:
        uid = make_user(c)
    inside = 0
    max_inside = 0
    lock = threading.Lock()
    errors = []

    def writer(i):
        nonlocal inside, max_inside
        try:
            with engine.begin() as c:
                rev = next_rev(c)
                with lock:
                    inside += 1
                    max_inside = max(max_inside, inside)
                time.sleep(random.random() * 0.01)  # give another writer the chance to overlap
                make_session(c, uid, sha=f"{i:064x}", rev=rev)
                with lock:
                    inside -= 1
        except Exception as exc:  # pragma: no cover
            errors.append(exc)

    threads = [threading.Thread(target=writer, args=(i,)) for i in range(16)]
    [t.start() for t in threads]
    [t.join() for t in threads]
    assert not errors
    with engine.connect() as c:
        revs = sorted(c.execute(select(models.sessions.c.rev)).scalars())
    assert revs == list(range(1, 17))
    assert max_inside == 1  # the counter's row lock keeps writers one at a time until commit


def test_migration_matches_models(engine):
    from alembic.autogenerate import compare_metadata
    from alembic.migration import MigrationContext

    with engine.connect() as conn:
        diff = compare_metadata(MigrationContext.configure(conn), models.metadata)
    assert diff == []


def test_users_are_keyed_by_netid_not_a_github_login(engine):
    from sqlalchemy import inspect

    columns = {c["name"] for c in inspect(engine).get_columns("users")}
    assert "netid" in columns and "github_login" not in columns
