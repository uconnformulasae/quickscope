"""The FastAPI application."""

from __future__ import annotations

import uuid
from datetime import datetime, timezone
from typing import Callable, Optional

from fastapi import FastAPI, HTTPException, Request
from pydantic import BaseModel, Field
from sqlalchemy import Engine, func, insert, select

from quickscope_server import blob_routes, models, sessions_api, tokens
from quickscope_server.blobs import BlobStore
from quickscope_server.config import Settings
from quickscope_server.github import GitHubClient


class GitHubSignIn(BaseModel):
    github_token: str = Field(min_length=1)


def create_app(
    settings: Settings,
    blob_store: Optional[BlobStore],
    github: GitHubClient,
    engine: Engine,
    clock: Optional[Callable[[], datetime]] = None,
) -> FastAPI:
    app = FastAPI(title="QuickScope sync server", version=settings.server_version)
    app.state.settings = settings
    app.state.blob_store = blob_store
    app.state.github = github
    app.state.engine = engine
    app.state.clock = clock or (lambda: datetime.now(timezone.utc))

    @app.get("/v1/meta")
    def meta() -> dict:
        """Version info and the reachability check. The only call that needs no token."""
        return {
            "server_version": settings.server_version,
            "min_client_version": settings.min_client_version,
            "github_client_id": settings.github_client_id,
        }

    @app.post("/v1/auth/github")
    def sign_in(body: GitHubSignIn, request: Request) -> dict:
        """Exchange a GitHub token for an API token, if the person is in the org."""
        if not github.token_belongs_to_app(body.github_token):
            raise HTTPException(401, "not_our_app")
        login = github.get_login(body.github_token)
        if not github.is_org_member(body.github_token, login, settings.github_org):
            raise HTTPException(401, "not_in_org")
        now = app.state.clock()
        # The GitHub token is not kept: it has done its job.
        with engine.begin() as conn:
            row = conn.execute(
                select(models.users).where(func.lower(models.users.c.github_login) == login.lower())
            ).mappings().first()
            if row is None:
                user_id, role = uuid.uuid4(), "member"
                conn.execute(insert(models.users).values(id=user_id, github_login=login, role=role))
            else:
                if row["disabled_at"] is not None:
                    raise HTTPException(403, "disabled")
                user_id, role = row["id"], row["role"]
            raw, expires_at = tokens.issue_token(conn, user_id, now, settings.token_ttl_days)
        return {
            "api_token": raw,
            "expires_at": expires_at.isoformat(),
            "user": {"login": login, "role": role},
        }

    app.include_router(blob_routes.router)
    app.include_router(sessions_api.router)
    app.include_router(sessions_api.router)
    return app
