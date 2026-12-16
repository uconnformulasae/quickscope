"""A self-contained server app for the laptop's integration tests (``uvicorn integration_app:app``).

Test use only. It starts its own S3-compatible store (moto), points the server at the
Postgres from ``compose.dev.yml``, starts from empty tables, and accepts CAS tickets of
the form ``ST-<netid>``. It is never part of the real server.
"""

from __future__ import annotations

import os
import socket

import boto3
from moto.server import ThreadedMotoServer
from sqlalchemy import MetaData

from quickscope_server.app import create_app
from quickscope_server.blobs import S3BlobStore
from quickscope_server.cas import HttpCasClient
from quickscope_server.config import load_settings
from quickscope_server.db import make_engine, run_migrations

DB_URL = os.environ.get("QS_TEST_DATABASE_URL", "postgresql+psycopg://postgres:pw@localhost:55433/qs_test")


def _free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class _TicketIsNetid:
    """``ST-<netid>`` is a ticket for that NetID, good for any address the server accepts."""

    def validate(self, ticket: str, service: str):
        return ticket[3:] if ticket.startswith("ST-") else None


_port = _free_port()
_s3 = ThreadedMotoServer(ip_address="127.0.0.1", port=_port, verbose=False)
_s3.start()
boto3.client("s3", endpoint_url=f"http://127.0.0.1:{_port}", aws_access_key_id="t", aws_secret_access_key="t",
             region_name="us-east-1").create_bucket(Bucket="integration")

_settings = load_settings({
    "DATABASE_URL": DB_URL, "S3_BUCKET": "integration", "S3_ENDPOINT_URL": f"http://127.0.0.1:{_port}",
    "S3_ACCESS_KEY": "t", "S3_SECRET_KEY": "t", "S3_REGION": "us-east-1",
})
_engine = make_engine(DB_URL)
with _engine.begin() as _conn:
    _meta = MetaData()
    _meta.reflect(_conn)
    _meta.drop_all(_conn)
run_migrations(_engine)

# QS_REAL_CAS=1 uses UConn's real CAS, to try a real NetID login by hand (storage stays a stand-in).
_cas = HttpCasClient(_settings) if os.environ.get("QS_REAL_CAS") else _TicketIsNetid()
app = create_app(_settings, S3BlobStore(_settings), _cas, _engine)
