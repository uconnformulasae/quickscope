"""The real server: ``uvicorn --factory quickscope_server.main:create``.

Reads the settings from the environment, brings the database up to date (it never
empties it) and serves.
"""

from __future__ import annotations

from fastapi import FastAPI

from quickscope_server.app import create_app
from quickscope_server.blobs import make_blob_store
from quickscope_server.cas import HttpCasClient
from quickscope_server.config import load_settings
from quickscope_server.db import make_engine, run_migrations


def create() -> FastAPI:
    settings = load_settings()
    engine = make_engine(settings.database_url)
    run_migrations(engine)
    return create_app(settings, make_blob_store(settings), HttpCasClient(settings), engine)
