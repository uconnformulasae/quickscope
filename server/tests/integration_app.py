"""A self-contained server app for the laptop's integration tests (``uvicorn integration_app:app``).

Test use only. It starts its own S3-compatible store (moto), points the server at the
Postgres from ``compose.dev.yml``, starts from empty tables, and accepts GitHub tokens of
the form ``gh-<login>`` as org members. It is never part of the real server.
"""

from __future__ import annotations

import os
import socket

import boto3
from moto.server import ThreadedMotoServer
from sqlalchemy import MetaData

from quickscope_server.app import create_app
from quickscope_server.blobs import S3BlobStore
from quickscope_server.config import load_settings
from quickscope_server.db import make_engine, run_migrations

DB_URL = os.environ.get("QS_TEST_DATABASE_URL", "postgresql+psycopg://postgres:pw@localhost:55433/qs_test")


def _free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class _TokenIsLogin:
    """``gh-pat`` is the GitHub token of user ``pat``; everyone is in the org."""

    def token_belongs_to_app(self, token: str) -> bool:
        return token.startswith("gh-")

    def get_login(self, token: str) -> str:
        return token[3:]

    def is_org_member(self, token: str, login: str, org: str) -> bool:
        return True


_port = _free_port()
_s3 = ThreadedMotoServer(ip_address="127.0.0.1", port=_port, verbose=False)
_s3.start()
boto3.client("s3", endpoint_url=f"http://127.0.0.1:{_port}", aws_access_key_id="t", aws_secret_access_key="t",
             region_name="us-east-1").create_bucket(Bucket="integration")

_settings = load_settings({
    "DATABASE_URL": DB_URL, "S3_BUCKET": "integration", "S3_ENDPOINT_URL": f"http://127.0.0.1:{_port}",
    "S3_ACCESS_KEY": "t", "S3_SECRET_KEY": "t", "S3_REGION": "us-east-1",
    "GITHUB_CLIENT_ID": "cid", "GITHUB_CLIENT_SECRET": "sec", "GITHUB_ORG": "org",
})
_engine = make_engine(DB_URL)
with _engine.begin() as _conn:
    _meta = MetaData()
    _meta.reflect(_conn)
    _meta.drop_all(_conn)
run_migrations(_engine)

app = create_app(_settings, S3BlobStore(_settings), _TokenIsLogin(), _engine)
