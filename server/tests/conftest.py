"""Shared fixtures: a migrated Postgres, an in-process S3 server, a fake GitHub, and a client.

Postgres comes from ``docker compose -f server/compose.dev.yml up -d`` (override the
URL with ``QS_TEST_DATABASE_URL``). The S3 store is moto, started once per run.
"""

from __future__ import annotations

import os
import socket
from dataclasses import dataclass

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
        "GITHUB_CLIENT_ID": "test-client-id", "GITHUB_CLIENT_SECRET": "test-client-secret",
        "GITHUB_ORG": "uconnformulasae",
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
        conn.execute(text("truncate table api_tokens, sessions, users restart identity cascade"))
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


@dataclass
class _GitHubUser:
    login: str
    in_org: bool = True
    our_app: bool = True


class FakeGitHub:
    """Stands in for GitHub: knows which tokens exist, whose they are, and who is in the org."""

    def __init__(self) -> None:
        self.users: dict[str, _GitHubUser] = {}
        self.calls: list[str] = []

    def add_user(self, token: str, login: str, *, in_org: bool = True, our_app: bool = True) -> str:
        self.users[token] = _GitHubUser(login, in_org, our_app)
        return token

    def token_belongs_to_app(self, token: str) -> bool:
        self.calls.append("token_belongs_to_app")
        user = self.users.get(token)
        return bool(user and user.our_app)

    def get_login(self, token: str) -> str:
        self.calls.append("get_login")
        return self.users[token].login

    def is_org_member(self, token: str, login: str, org: str) -> bool:
        self.calls.append("is_org_member")
        return self.users[token].in_org


@pytest.fixture
def github() -> FakeGitHub:
    return FakeGitHub()


@pytest.fixture
def app(settings, engine, blob_store, github):
    from quickscope_server.app import create_app

    return create_app(settings, blob_store, github, engine)


@pytest.fixture
def client(app):
    from fastapi.testclient import TestClient

    with TestClient(app) as c:
        yield c
