"""Shared fixtures: a migrated Postgres, an in-process S3 server, a fake GitHub, and a client.

Postgres comes from ``docker compose -f server/compose.dev.yml up -d`` (override the
URL with ``QS_TEST_DATABASE_URL``). The S3 store is moto, started once per run.
"""

from __future__ import annotations

import os
import socket

import pytest

TEST_DB_URL = os.environ.get("QS_TEST_DATABASE_URL", "postgresql+psycopg://postgres:pw@localhost:55433/qs_test")
BUCKET = "quickscope-test"


def _free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


@pytest.fixture(scope="session")
def s3_endpoint():
    from moto.server import ThreadedMotoServer

    port = _free_port()
    server = ThreadedMotoServer(ip_address="127.0.0.1", port=port, verbose=False)
    server.start()
    yield f"http://127.0.0.1:{port}"
    server.stop()


@pytest.fixture(scope="session")
def _bucket(s3_endpoint):
    import boto3

    client = boto3.client("s3", endpoint_url=s3_endpoint, aws_access_key_id="test",
                          aws_secret_access_key="test", region_name="us-east-1")
    client.create_bucket(Bucket=BUCKET)
    return client


@pytest.fixture
def settings(s3_endpoint):
    from quickscope_server.config import load_settings

    return load_settings({
        "DATABASE_URL": TEST_DB_URL, "S3_BUCKET": BUCKET, "S3_ENDPOINT_URL": s3_endpoint,
        "S3_ACCESS_KEY": "test", "S3_SECRET_KEY": "test", "S3_REGION": "us-east-1",
    })


@pytest.fixture(scope="session")
def _migrated_engine():
    from sqlalchemy import MetaData

    from quickscope_server.db import make_engine, run_migrations

    engine = make_engine(TEST_DB_URL)
    with engine.begin() as conn:  # start every run from nothing
        meta = MetaData()
        meta.reflect(conn)
        meta.drop_all(conn)
    run_migrations(engine)
    yield engine
    engine.dispose()


@pytest.fixture
def engine(_migrated_engine):
    """The migrated database, emptied before each test (the rev counter back to 0)."""
    from sqlalchemy import text

    with _migrated_engine.begin() as conn:
        conn.execute(text("truncate table activity, api_tokens, sessions, users restart identity cascade"))
        conn.execute(text("update rev_counter set value = 0"))
    return _migrated_engine


@pytest.fixture
def blob_store(settings, _bucket):
    """An S3 blob store over an emptied test bucket."""
    from quickscope_server.blobs import S3BlobStore

    for page in _bucket.get_paginator("list_objects_v2").paginate(Bucket=BUCKET):
        for obj in page.get("Contents", []):
            _bucket.delete_object(Bucket=BUCKET, Key=obj["Key"])
    return S3BlobStore(settings)


class FakeCas:
    """Stands in for UConn CAS: hands out one-use tickets and says whose they are."""

    SERVICE = "http://localhost:51234/api/sync/cas/callback?state=" + "a" * 43

    def __init__(self) -> None:
        self.tickets: dict[str, tuple[str, str]] = {}
        self.calls: list[tuple[str, str]] = []
        self.down = False
        self._count = 0

    def issue(self, netid: str, service: str = SERVICE) -> str:
        self._count += 1
        ticket = f"ST-{self._count}-{netid}"
        self.tickets[ticket] = (netid, service)
        return ticket

    def validate(self, ticket: str, service: str):
        from quickscope_server.cas import CasUnavailable

        self.calls.append((ticket, service))
        if self.down:
            raise CasUnavailable("CAS is down")
        known = self.tickets.pop(ticket, None)           # a ticket works once, for one address
        return known[0] if known and known[1] == service else None

    def sign_in(self, client, netid: str):
        """Sign ``netid`` in through the server, as a laptop would."""
        return client.post("/v1/auth/cas", json={"ticket": self.issue(netid), "service": self.SERVICE})


@pytest.fixture
def cas() -> FakeCas:
    return FakeCas()


@pytest.fixture
def app(settings, engine, blob_store, cas):
    from quickscope_server.app import create_app

    return create_app(settings, blob_store, cas, engine)


@pytest.fixture
def client(app):
    from fastapi.testclient import TestClient

    with TestClient(app) as c:
        yield c
