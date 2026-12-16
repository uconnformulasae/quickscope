"""FastAPI dependencies: who is calling, and are they an admin."""

from __future__ import annotations

from typing import Optional

from fastapi import Depends, Header, HTTPException, Request

from quickscope_server.tokens import User, verify_token


def _unauthorized() -> HTTPException:
    return HTTPException(401, "invalid_token", headers={"WWW-Authenticate": "Bearer"})


def current_user(request: Request, authorization: Optional[str] = Header(None)) -> User:
    """The signed-in user for this request (401 for a missing, malformed or invalid token)."""
    if not authorization:
        raise _unauthorized()
    scheme, _, raw = authorization.partition(" ")
    if scheme.lower() != "bearer" or not raw.strip():
        raise _unauthorized()
    with request.app.state.engine.connect() as conn:
        user = verify_token(conn, raw.strip(), request.app.state.clock())
    if user is None:
        raise _unauthorized()
    return user


def require_admin(user: User = Depends(current_user)) -> User:
    if user.role != "admin":
        raise HTTPException(403, "admin_only")
    return user
