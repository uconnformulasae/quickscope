import hashlib
import uuid
from datetime import datetime, timedelta, timezone

import pytest
from fastapi import Depends
from sqlalchemy import insert, select, text

from quickscope_server import models, tokens
from quickscope_server.auth import current_user, require_admin

SERVICE = "http://localhost:51234/api/sync/cas/callback?state=" + "a" * 43


@pytest.fixture
def protected(app):
    """Two throwaway routes that exercise the auth dependencies."""
    app.add_api_route("/v1/_whoami", lambda user=Depends(current_user): {"login": user.netid, "role": user.role})
    app.add_api_route("/v1/_admin", lambda user=Depends(require_admin): {"ok": True})
    return app


def sign_in(client, cas, netid="pat12345"):
    return cas.sign_in(client, netid)


def bearer(res):
    return {"Authorization": f"Bearer {res.json()['api_token']}"}


def set_role(engine, netid, role):
    with engine.begin() as c:
        c.execute(text("update users set role = :r where netid = :l"), {"r": role, "l": netid})


def count_users(engine):
    with engine.connect() as c:
        return c.execute(text("select count(*) from users")).scalar()


def test_meta_needs_no_auth_and_names_the_cas_server(client, settings):
    body = client.get("/v1/meta").json()
    assert body == {"server_version": settings.server_version, "min_client_version": "0.0.0",
                    "cas_server_url": "https://login.uconn.edu/cas"}


def test_sign_in_creates_member_and_returns_a_working_token(client, cas, protected):
    res = sign_in(client, cas)
    assert res.status_code == 200
    body = res.json()
    assert body["user"] == {"login": "pat12345", "role": "member"}
    assert len(body["api_token"]) >= 43 and body["expires_at"]
    who = client.get("/v1/_whoami", headers=bearer(res))
    assert who.json() == {"login": "pat12345", "role": "member"}


def test_the_ticket_is_checked_for_the_address_it_came_with(client, cas):
    sign_in(client, cas)
    [(ticket, service)] = cas.calls
    assert ticket.startswith("ST-") and service == SERVICE


def test_token_expires_in_ninety_days(client, cas):
    res = sign_in(client, cas)
    expires = datetime.fromisoformat(res.json()["expires_at"])
    assert abs((expires - datetime.now(timezone.utc)) - timedelta(days=90)) < timedelta(minutes=1)


def test_second_sign_in_keeps_role_and_user(client, cas, engine):
    sign_in(client, cas)
    set_role(engine, "pat12345", "admin")
    again = sign_in(client, cas)
    assert again.json()["user"]["role"] == "admin"
    assert count_users(engine) == 1


def test_a_preprovisioned_admin_matches_the_netid_ignoring_case(client, cas, engine):
    with engine.begin() as c:
        c.execute(insert(models.users).values(id=uuid.uuid4(), netid="Pat12345", role="admin"))
    res = sign_in(client, cas, "pat12345")
    assert res.json()["user"]["role"] == "admin"
    assert count_users(engine) == 1


def test_a_new_netid_is_stored_in_lower_case(client, cas, engine):
    sign_in(client, cas, "PAT12345")
    with engine.connect() as c:
        assert c.execute(text("select netid from users")).scalars().all() == ["pat12345"]


def test_a_ticket_cas_does_not_know_is_refused(client, cas, engine):
    res = client.post("/v1/auth/cas", json={"ticket": "ST-999-nobody", "service": SERVICE})
    assert res.status_code == 401 and res.json()["detail"] == "invalid_ticket"
    assert count_users(engine) == 0


def test_a_ticket_works_only_once(client, cas):
    ticket = cas.issue("pat12345")
    body = {"ticket": ticket, "service": SERVICE}
    assert client.post("/v1/auth/cas", json=body).status_code == 200
    again = client.post("/v1/auth/cas", json=body)
    assert again.status_code == 401 and again.json()["detail"] == "invalid_ticket"


@pytest.mark.parametrize("service", [
    "https://example.com/cb",
    "http://localhost:51234/other?state=" + "a" * 43,
    "http://localhost:51234/api/sync/cas/callback",
    "http://evil.example/http://localhost:51234/api/sync/cas/callback?state=" + "a" * 43,
])
def test_a_ticket_for_another_address_is_refused_before_cas_is_asked(client, cas, engine, service):
    res = client.post("/v1/auth/cas", json={"ticket": cas.issue("pat12345", service), "service": service})
    assert res.status_code == 400 and res.json()["detail"] == "bad_service"
    assert cas.calls == [] and count_users(engine) == 0


def test_a_ticket_made_for_a_different_address_than_the_one_sent_is_refused(client, cas):
    other = "http://localhost:51234/api/sync/cas/callback?state=" + "b" * 43
    res = client.post("/v1/auth/cas", json={"ticket": cas.issue("pat12345", other), "service": SERVICE})
    assert res.status_code == 401 and res.json()["detail"] == "invalid_ticket"


@pytest.mark.parametrize("ticket", ["TGT-1-x", "ST-", "not a ticket", "ST-1 2"])
def test_a_malformed_ticket_is_refused_without_asking_cas(client, cas, ticket):
    res = client.post("/v1/auth/cas", json={"ticket": ticket, "service": SERVICE})
    assert res.status_code == 401 and res.json()["detail"] == "invalid_ticket"
    assert cas.calls == []


def test_cas_being_down_is_a_502_and_creates_nobody(client, cas, engine):
    cas.down = True
    res = sign_in(client, cas)
    assert res.status_code == 502 and res.json()["detail"] == "cas_unavailable"
    assert count_users(engine) == 0


def test_disabled_user_cannot_sign_in_and_existing_tokens_stop_working(client, cas, engine, protected):
    res = sign_in(client, cas)
    headers = bearer(res)
    with engine.begin() as c:
        c.execute(text("update users set disabled_at = now() where netid = 'pat12345'"))
    assert client.get("/v1/_whoami", headers=headers).status_code == 401
    again = sign_in(client, cas)
    assert again.status_code == 403 and again.json()["detail"] == "disabled"
    with engine.connect() as c:
        assert c.execute(text("select count(*) from api_tokens")).scalar() == 1      # none issued the second time


def test_expired_token_401(client, engine, protected):
    uid = uuid.uuid4()
    with engine.begin() as c:
        c.execute(insert(models.users).values(id=uid, netid="pat12345", role="member"))
        raw, _ = tokens.issue_token(c, uid, datetime.now(timezone.utc) - timedelta(days=100), 90)
    assert client.get("/v1/_whoami", headers={"Authorization": f"Bearer {raw}"}).status_code == 401


def test_token_just_inside_its_life_still_works(client, engine, protected):
    uid = uuid.uuid4()
    with engine.begin() as c:
        c.execute(insert(models.users).values(id=uid, netid="pat12345", role="member"))
        raw, _ = tokens.issue_token(c, uid, datetime.now(timezone.utc) - timedelta(days=89), 90)
    assert client.get("/v1/_whoami", headers={"Authorization": f"Bearer {raw}"}).status_code == 200


def test_revoked_token_401(client, cas, engine, protected):
    res = sign_in(client, cas)
    with engine.begin() as c:
        c.execute(text("update api_tokens set revoked_at = now()"))
    assert client.get("/v1/_whoami", headers=bearer(res)).status_code == 401


def test_only_the_hash_of_the_token_is_stored(client, cas, engine):
    res = sign_in(client, cas)
    raw = res.json()["api_token"]
    with engine.connect() as c:
        rows = c.execute(select(models.api_tokens)).mappings().all()
    assert [bytes(r["token_hash"]) for r in rows] == [hashlib.sha256(raw.encode()).digest()]


def test_the_cas_ticket_is_never_stored(client, cas, engine):
    ticket = cas.issue("pat12345")
    client.post("/v1/auth/cas", json={"ticket": ticket, "service": SERVICE})
    with engine.connect() as c:
        dump = " ".join(str(row) for table in ("users", "api_tokens", "sessions")
                        for row in c.execute(text(f"select * from {table}")))
    assert ticket not in dump


@pytest.mark.parametrize("header", [None, "", "Bearer", "Bearer ", "Basic abc", "Bearer not-a-real-token", "bearer"])
def test_missing_or_bad_authorization_is_401(client, protected, header):
    headers = {"Authorization": header} if header is not None else {}
    res = client.get("/v1/_whoami", headers=headers)
    assert res.status_code == 401 and res.headers["www-authenticate"] == "Bearer"


def test_member_cannot_reach_the_admin_dependency(client, cas, engine, protected):
    member = sign_in(client, cas)
    assert client.get("/v1/_admin", headers=bearer(member)).status_code == 403
    set_role(engine, "pat12345", "admin")
    assert client.get("/v1/_admin", headers=bearer(member)).status_code == 200
    assert client.get("/v1/_admin").status_code == 401


@pytest.mark.parametrize("body", [{}, {"ticket": ""}, {"service": SERVICE}, {"ticket": "ST-1", "service": ""},
                                  {"ticket": "ST-" + "a" * 400, "service": SERVICE}])
def test_sign_in_body_must_have_a_ticket_and_an_address(client, body):
    assert client.post("/v1/auth/cas", json=body).status_code == 422


def test_the_old_github_sign_in_is_gone(client):
    assert client.post("/v1/auth/github", json={"github_token": "x"}).status_code == 404
