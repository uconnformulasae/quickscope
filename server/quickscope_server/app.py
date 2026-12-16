"""The FastAPI application."""

from __future__ import annotations

import uuid
from datetime import datetime, timezone
from typing import Callable, Optional

from fastapi import FastAPI, HTTPException, Request
from pydantic import BaseModel, Field
from sqlalchemy import Engine, func, insert, select

from quickscope_server import activity, blob_routes, models, sessions_api, tokens
from quickscope_server.blobs import BlobStore
from quickscope_server.config import Settings
from quickscope_server.cas import CasClient, CasUnavailable, valid_service, valid_ticket


class CasSignIn(BaseModel):
    ticket: str = Field(min_length=1, max_length=300)
    service: str = Field(min_length=1, max_length=300)


def create_app(
    settings: Settings,
    blob_store: Optional[BlobStore],
    cas: CasClient,
    engine: Engine,
    clock: Optional[Callable[[], datetime]] = None,
) -> FastAPI:
    app = FastAPI(title="QuickScope sync server", version=settings.server_version)
    app.state.settings = settings
    app.state.blob_store = blob_store
    app.state.cas = cas
    app.state.engine = engine
    app.state.clock = clock or (lambda: datetime.now(timezone.utc))

    @app.get("/v1/meta")
    def meta() -> dict:
        """Version info and the reachability check. The only call that needs no token."""
        return {
            "server_version": settings.server_version,
            "min_client_version": settings.min_client_version,
            "cas_server_url": settings.cas_server_url,
        }

    @app.post("/v1/auth/cas")
    def sign_in(body: CasSignIn) -> dict:
        """Exchange a UConn CAS ticket for an API token. Anyone with a NetID becomes a member."""
        if not valid_service(body.service):
            raise HTTPException(400, "bad_service")
        if not valid_ticket(body.ticket):
            raise HTTPException(401, "invalid_ticket")
        try:
            netid = cas.validate(body.ticket, body.service)
        except CasUnavailable:
            raise HTTPException(502, "cas_unavailable")
        if netid is None:
            raise HTTPException(401, "invalid_ticket")
        netid = netid.lower()
        now = app.state.clock()
        # The ticket is not kept: it has done its job.
        with engine.begin() as conn:
            row = conn.execute(
                select(models.users).where(func.lower(models.users.c.netid) == netid.lower())
            ).mappings().first()
            if row is None:
                user_id, role = uuid.uuid4(), "member"
                conn.execute(insert(models.users).values(id=user_id, netid=netid, role=role))
            else:
                if row["disabled_at"] is not None:
                    raise HTTPException(403, "disabled")
                user_id, role = row["id"], row["role"]
            raw, expires_at = tokens.issue_token(conn, user_id, now, settings.token_ttl_days)
        return {
            "api_token": raw,
            "expires_at": expires_at.isoformat(),
            "user": {"login": netid, "role": role},
        }

    app.include_router(blob_routes.router)
    app.include_router(sessions_api.router)
    app.include_router(activity.router)
    return app
