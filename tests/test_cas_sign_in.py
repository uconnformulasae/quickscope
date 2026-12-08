"""Signing in with a UConn NetID: the laptop receives the CAS login, the team server checks the ticket."""

from urllib.parse import quote

import pytest
from fastapi.testclient import TestClient

from fake_sync_server import FakeServer
from main import app
from services import cas_sign_in, settings_store, sync_runtime, sync_state, token_store
from services.sync_client import SyncForbidden, SyncRejected, SyncUnauthorized, SyncUnreachable

client = TestClient(app)
URL = "https://sync.example.org"
CAS = "https://login.uconn.edu/cas"
PORT = 51877


@pytest.fixture
def team(monkeypatch):
    settings_store.update({"sync_server_url": URL})
    monkeypatch.setenv("QUICKSCOPE_PORT", str(PORT))
    fake = FakeServer()
    monkeypatch.setattr(sync_runtime, "make_client", lambda url, token: fake)
    return fake


@pytest.fixture
def passes(monkeypatch):
    calls = []
    monkeypatch.setattr(sync_runtime, "request_pass", lambda: calls.append(1))
    return calls


@pytest.fixture(autouse=True)
def _clean_logins():
    cas_sign_in.reset()
    yield
    cas_sign_in.reset()


def start():
    return client.post("/api/sync/sign-in/start").json()


def callback(state, ticket="ST-pat12345"):
    params = {"state": state}
    if ticket is not None:
        params["ticket"] = ticket
    return client.get("/api/sync/cas/callback", params=params)


def poll(state):
    return client.post("/api/sync/sign-in/poll", json={"state": state}).json()


# ─── Starting ────────────────────────────────────────────────────────────────


def test_start_needs_a_server_address():
    res = client.post("/api/sync/sign-in/start")
    assert res.status_code == 400 and "address" in res.json()["detail"]


def test_start_sends_the_person_to_uconn_with_a_callback_on_this_laptop(team):
    body = start()
    service = f"http://localhost:{PORT}/api/sync/cas/callback?state={body['state']}"
    assert body["login_url"] == f"{CAS}/login?service={quote(service, safe='')}"
    assert len(body["state"]) >= 43 and body["expires_in"] == 600 and body["interval"] == 2
    assert set(body) == {"state", "login_url", "expires_in", "interval"}


def test_every_start_gets_a_new_state(team):
    assert len({start()["state"] for _ in range(5)}) == 5


def test_start_reports_an_unreachable_team_server(team):
    team.errors["meta"] = SyncUnreachable("down")
    res = client.post("/api/sync/sign-in/start")
    assert res.status_code == 502 and "reach" in res.json()["detail"].lower()


@pytest.mark.parametrize("meta", [{}, {"cas_server_url": ""}, {"cas_server_url": "http://login.uconn.edu/cas"},
                                  {"cas_server_url": "javascript:alert(1)"}, {"cas_server_url": 5}])
def test_start_refuses_a_login_address_that_is_not_https(team, meta, monkeypatch):
    monkeypatch.setattr(team, "meta", lambda: {"server_version": "t", "min_client_version": "0.0.0", **meta})
    res = client.post("/api/sync/sign-in/start")
    assert res.status_code == 502 and "login" in res.json()["detail"].lower()


# ─── The callback and the poll ───────────────────────────────────────────────


def test_a_good_login_signs_in_stores_the_token_safely_and_remembers_the_user(team, passes):
    state = start()["state"]
    assert poll(state) == {"status": "pending", "interval": 2}
    res = callback(state)
    assert res.status_code == 200 and "signed in" in res.text.lower()
    assert poll(state) == {"status": "signed_in", "user": {"login": "pat12345", "role": "member"}}
    assert token_store.load_token() == "api-pat12345"
    assert sync_state.load()["user"] == {"login": "pat12345", "role": "member"}
    assert "api-pat12345" not in settings_store.SETTINGS_FILE.read_text() and "ST-1" not in str(sync_state.load())
    assert passes == [1]
    assert client.get("/api/sync/status").json()["signed_in"] is True


def test_the_team_server_is_given_the_ticket_and_the_exact_address(team):
    state = start()["state"]
    callback(state, "ST-77-pat12345")
    assert team.cas_calls == [("ST-77-pat12345", f"http://localhost:{PORT}/api/sync/cas/callback?state={state}")]


def test_the_page_never_shows_the_ticket_or_the_token_and_is_not_cached(team):
    res = callback(start()["state"], "ST-424242-pat12345")
    assert "ST-424242" not in res.text and "api-pat12345" not in res.text
    assert res.headers["cache-control"] == "no-store" and res.headers["referrer-policy"] == "no-referrer"


def test_a_state_works_once(team):
    state = start()["state"]
    assert callback(state).status_code == 200
    again = callback(state, "ST-2-sam12345")
    assert again.status_code == 400 and "expired or was already used" in again.text
    assert len(team.cas_calls) == 1


def test_an_unknown_state_signs_nobody_in(team, passes):
    res = callback("x" * 43)
    assert res.status_code == 400
    assert team.cas_calls == [] and token_store.load_token() is None and passes == []


def test_a_callback_made_for_another_laptops_login_is_ignored(team):
    mine = start()["state"]
    callback("z" * 43, "ST-9-sam12345")                         # a web page pushing someone else's ticket
    assert team.cas_calls == [] and poll(mine) == {"status": "pending", "interval": 2}


def test_an_expired_login_cannot_finish(team, monkeypatch):
    clock = [1000.0]
    monkeypatch.setattr(cas_sign_in, "_now", lambda: clock[0])
    state = start()["state"]
    clock[0] += 601
    assert callback(state).status_code == 400 and team.cas_calls == []
    assert poll(state)["status"] == "error"


def test_a_login_just_inside_its_time_still_works(team, monkeypatch):
    clock = [1000.0]
    monkeypatch.setattr(cas_sign_in, "_now", lambda: clock[0])
    state = start()["state"]
    clock[0] += 599
    assert callback(state).status_code == 200


def test_a_login_cancelled_at_uconn_has_no_ticket_and_says_so(team):
    state = start()["state"]
    assert callback(state, None).status_code == 400
    body = poll(state)
    assert body["status"] == "error" and "uconn" in body["error"].lower()
    assert team.cas_calls == [] and token_store.load_token() is None


@pytest.mark.parametrize("error,words", [
    (SyncUnauthorized("invalid_ticket"), "UConn"),
    (SyncForbidden("disabled"), "disabled"),
    (SyncRejected(400, "bad_service"), "Update QuickScope"),
    (SyncRejected(502, "cas_unavailable"), "UConn"),
    (SyncRejected(500, "boom"), "500"),
    (SyncUnreachable("down"), "reach"),
])
def test_a_refusal_is_explained_and_signs_nobody_in(team, error, words):
    team.errors["cas_sign_in"] = error
    state = start()["state"]
    res = callback(state)
    assert res.status_code == 400
    body = poll(state)
    assert body["status"] == "error" and words in body["error"]
    assert token_store.load_token() is None and sync_state.load()["user"] is None


def test_the_result_is_given_once(team):
    state = start()["state"]
    callback(state)
    assert poll(state)["status"] == "signed_in"
    assert poll(state)["status"] == "error"


def test_poll_of_an_unknown_state_is_an_error_not_a_hang(team):
    assert poll("nope")["status"] == "error"


def test_poll_without_a_state_is_422(team):
    assert client.post("/api/sync/sign-in/poll", json={}).status_code == 422


def test_only_a_few_logins_wait_at_once_and_the_oldest_is_dropped(team):
    states = [start()["state"] for _ in range(cas_sign_in.MAX_PENDING + 3)]
    assert poll(states[0])["status"] == "error"
    assert poll(states[-1])["status"] == "pending"


def test_signing_in_after_a_sign_out_works(team):
    callback(start()["state"])
    client.post("/api/sync/sign-out")
    assert token_store.load_token() is None
    callback(start()["state"], "ST-sam12345")
    assert token_store.load_token() == "api-sam12345"


def test_the_old_github_routes_are_gone():
    assert client.post("/api/sync/sign-in/poll", json={"device_code": "dc"}).status_code == 422
