import hashlib
import uuid
from datetime import datetime, timedelta, timezone

import pytest
from fastapi import Depends
from sqlalchemy import insert, select, text

from quickscope_server import models, tokens
from quickscope_server.auth import current_user, require_admin


@pytest.fixture
def protected(app):
    """Two throwaway routes that exercise the auth dependencies."""
    app.add_api_route("/v1/_whoami", lambda user=Depends(current_user): {"login": user.github_login, "role": user.role})
    app.add_api_route("/v1/_admin", lambda user=Depends(require_admin): {"ok": True})
    return app


def sign_in(client, github, login="pat", token="gh-1", **kw):
    github.add_user(token, login, **kw)
    return client.post("/v1/auth/github", json={"github_token": token})


def bearer(res):
    return {"Authorization": f"Bearer {res.json()['api_token']}"}


def set_role(engine, login, role):
    with engine.begin() as c:
        c.execute(text("update users set role = :r where github_login = :l"), {"r": role, "l": login})


def test_meta_needs_no_auth(client, settings):
    body = client.get("/v1/meta").json()
    assert body == {"server_version": settings.server_version, "min_client_version": "0.0.0",
                    "github_client_id": "test-client-id"}


def test_sign_in_creates_member_and_returns_a_working_token(client, github, protected):
    res = sign_in(client, github)
    assert res.status_code == 200
    body = res.json()
    assert body["user"] == {"login": "pat", "role": "member"}
    assert len(body["api_token"]) >= 43 and body["expires_at"]
    who = client.get("/v1/_whoami", headers=bearer(res))
    assert who.json() == {"login": "pat", "role": "member"}


def test_token_expires_in_ninety_days(client, github, engine):
    res = sign_in(client, github)
    expires = datetime.fromisoformat(res.json()["expires_at"])
    assert abs((expires - datetime.now(timezone.utc)) - timedelta(days=90)) < timedelta(minutes=1)


def test_second_sign_in_keeps_role_and_user(client, github, engine):
    sign_in(client, github)
    set_role(engine, "pat", "admin")
    again = sign_in(client, github)
    assert again.json()["user"]["role"] == "admin"
    with engine.connect() as c:
        assert c.execute(text("select count(*) from users")).scalar() == 1


def test_a_preprovisioned_admin_matches_the_github_login_ignoring_case(client, github, engine):
    with engine.begin() as c:
        c.execute(insert(models.users).values(id=uuid.uuid4(), github_login="Pat", role="admin"))
    res = sign_in(client, github, login="pat")
    assert res.json()["user"]["role"] == "admin"
    with engine.connect() as c:
        assert c.execute(text("select count(*) from users")).scalar() == 1


def test_token_from_another_app_is_refused(client, github):
    res = sign_in(client, github, our_app=False)
    assert res.status_code == 401 and res.json()["detail"] == "not_our_app"


def test_non_member_of_the_org_is_refused(client, github, engine):
    res = sign_in(client, github, in_org=False)
    assert res.status_code == 401 and res.json()["detail"] == "not_in_org"
    with engine.connect() as c:
        assert c.execute(text("select count(*) from users")).scalar() == 0


def test_the_app_check_runs_before_anything_else(client, github):
    sign_in(client, github, our_app=False)
    assert github.calls == ["token_belongs_to_app"]


def test_disabled_user_cannot_sign_in_and_existing_tokens_stop_working(client, github, engine, protected):
    res = sign_in(client, github)
    headers = bearer(res)
    with engine.begin() as c:
        c.execute(text("update users set disabled_at = now() where github_login = 'pat'"))
    assert client.get("/v1/_whoami", headers=headers).status_code == 401
    again = client.post("/v1/auth/github", json={"github_token": "gh-1"})
    assert again.status_code == 403 and again.json()["detail"] == "disabled"


def test_expired_token_401(client, engine, protected):
    uid = uuid.uuid4()
    with engine.begin() as c:
        c.execute(insert(models.users).values(id=uid, github_login="pat", role="member"))
        raw, _ = tokens.issue_token(c, uid, datetime.now(timezone.utc) - timedelta(days=100), 90)
    assert client.get("/v1/_whoami", headers={"Authorization": f"Bearer {raw}"}).status_code == 401


def test_token_just_inside_its_life_still_works(client, engine, protected):
    uid = uuid.uuid4()
    with engine.begin() as c:
        c.execute(insert(models.users).values(id=uid, github_login="pat", role="member"))
        raw, _ = tokens.issue_token(c, uid, datetime.now(timezone.utc) - timedelta(days=89), 90)
    assert client.get("/v1/_whoami", headers={"Authorization": f"Bearer {raw}"}).status_code == 200


def test_revoked_token_401(client, github, engine, protected):
    res = sign_in(client, github)
    with engine.begin() as c:
        c.execute(text("update api_tokens set revoked_at = now()"))
    assert client.get("/v1/_whoami", headers=bearer(res)).status_code == 401


def test_only_the_hash_of_the_token_is_stored(client, github, engine):
    res = sign_in(client, github)
    raw = res.json()["api_token"]
    with engine.connect() as c:
        rows = c.execute(select(models.api_tokens)).mappings().all()
    assert [bytes(r["token_hash"]) for r in rows] == [hashlib.sha256(raw.encode()).digest()]


def test_github_token_is_never_stored(client, github, engine):
    sign_in(client, github, token="gho_supersecret")
    with engine.connect() as c:
        dump = " ".join(str(row) for table in ("users", "api_tokens", "sessions")
                        for row in c.execute(text(f"select * from {table}")))
    assert "gho_supersecret" not in dump


@pytest.mark.parametrize("header", [None, "", "Bearer", "Bearer ", "Basic abc", "Bearer not-a-real-token", "bearer"])
def test_missing_or_bad_authorization_is_401(client, protected, header):
    headers = {"Authorization": header} if header is not None else {}
    res = client.get("/v1/_whoami", headers=headers)
    assert res.status_code == 401 and res.headers["www-authenticate"] == "Bearer"


def test_member_cannot_reach_the_admin_dependency(client, github, engine, protected):
    member = sign_in(client, github, login="pat", token="gh-1")
    assert client.get("/v1/_admin", headers=bearer(member)).status_code == 403
    set_role(engine, "pat", "admin")
    assert client.get("/v1/_admin", headers=bearer(member)).status_code == 200
    assert client.get("/v1/_admin").status_code == 401


def test_sign_in_body_must_have_a_token(client):
    assert client.post("/v1/auth/github", json={}).status_code == 422
    assert client.post("/v1/auth/github", json={"github_token": ""}).status_code == 422
