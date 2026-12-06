"""Team-sync routes: status, GitHub sign-in, upload requests, team delete, open-to-download."""

import httpx
import pytest
from fastapi.testclient import TestClient

from fake_sync_server import FakeServer, sha
from main import app
from services import github_device_flow, session_store, settings_store, sync_files, sync_runtime, sync_state, token_store
from services.sync_client import SyncForbidden, SyncRejected, SyncUnauthorized, SyncUnreachable

client = TestClient(app)
URL = "https://sync.example.org"


@pytest.fixture
def team(monkeypatch):
    """A configured server address and a fake team server behind it."""
    settings_store.update({"sync_server_url": URL})
    fake = FakeServer()
    made = []

    def make_client(url, token):
        made.append((url, token))
        return fake

    monkeypatch.setattr(sync_runtime, "make_client", make_client)
    fake.made = made
    return fake


@pytest.fixture
def passes(monkeypatch):
    calls = []
    monkeypatch.setattr(sync_runtime, "request_pass", lambda: calls.append(1))
    return calls


def sign_in_as(login="pat", role="member", token="api-token"):
    token_store.save_token(token)
    state = sync_state.load()
    state["user"] = {"login": login, "role": role}
    state["server"] = URL
    sync_state.save(state)


def local(name="run.xrk", data=b"bytes", file=True, **flags):
    path = session_store.session_file_path(name)
    if file:
        path.write_bytes(data)
    entry = session_store.add_session(name, source="manual_upload", local_path=str(path) if file else None, sha256=sha(data))
    if flags:
        session_store.update_session(entry["id"], from_server=True, **flags)
    return session_store.get_session(entry["id"])


# ─── Status ──────────────────────────────────────────────────────────────────


def test_status_when_unconfigured():
    body = client.get("/api/sync/status").json()
    assert body == {"configured": False, "signed_in": False, "user": None, "state": "off",
                    "last_sync": None, "queued_uploads": 0, "notices": []}


def test_status_when_configured_but_signed_out(team):
    body = client.get("/api/sync/status").json()
    assert body["configured"] is True and body["signed_in"] is False and body["state"] == "signed_out"


def test_status_when_signed_in_reports_user_queue_and_notices(team):
    sign_in_as("ada", "admin")
    local("a.xrk", b"a", upload_requested=True)
    local("b.xrk", b"b", remote_rev=2, upload_requested=False)
    sync_state.add_notice("Something to know")
    body = client.get("/api/sync/status").json()
    assert body["signed_in"] is True and body["user"] == {"login": "ada", "role": "admin"} and body["state"] == "idle"
    assert body["queued_uploads"] == 1 and body["notices"] == ["Something to know"]


def test_status_never_contains_the_token(team):
    sign_in_as(token="super-secret-token")
    assert "super-secret-token" not in client.get("/api/sync/status").text


def test_a_token_without_a_recorded_user_counts_as_signed_out(team):
    token_store.save_token("tok")
    assert client.get("/api/sync/status").json()["signed_in"] is False


def test_sync_now_asks_for_a_pass(team, passes):
    assert client.post("/api/sync/now").json() == {"ok": True} and passes == [1]


def test_notices_can_be_cleared(team):
    sync_state.add_notice("x")
    client.post("/api/sync/notices/clear")
    assert sync_state.load()["notices"] == []


# ─── GitHub sign-in (device flow) ────────────────────────────────────────────


def github_http(responses):
    seen = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append((str(request.url), dict(httpx.QueryParams(request.content.decode())) if request.content else {},
                     request.headers.get("accept")))
        return httpx.Response(200, json=responses.pop(0))

    return httpx.Client(transport=httpx.MockTransport(handler)), seen


def test_sign_in_start_needs_a_server_address():
    res = client.post("/api/sync/sign-in/start")
    assert res.status_code == 400 and "address" in res.json()["detail"]


def test_sign_in_start_returns_the_code_to_type(team, monkeypatch):
    http, seen = github_http([{"device_code": "dc", "user_code": "ABCD-1234",
                               "verification_uri": "https://github.com/login/device", "expires_in": 900, "interval": 5}])
    monkeypatch.setattr(github_device_flow, "make_http", lambda: http)
    body = client.post("/api/sync/sign-in/start").json()
    assert body == {"device_code": "dc", "user_code": "ABCD-1234",
                    "verification_uri": "https://github.com/login/device", "expires_in": 900, "interval": 5}
    url, form, accept = seen[0]
    assert url == "https://github.com/login/device/code" and form == {"client_id": "cid", "scope": "read:org"}
    assert accept == "application/json"


def test_sign_in_start_reports_an_unreachable_team_server(team):
    team.errors["meta"] = SyncUnreachable("down")
    res = client.post("/api/sync/sign-in/start")
    assert res.status_code == 502 and "reach" in res.json()["detail"].lower()


def test_sign_in_start_reports_github_trouble(team, monkeypatch):
    def broken():
        raise httpx.ConnectError("no github")

    monkeypatch.setattr(github_device_flow, "make_http", lambda: httpx.Client(transport=httpx.MockTransport(lambda r: broken())))
    res = client.post("/api/sync/sign-in/start")
    assert res.status_code == 502 and "github" in res.json()["detail"].lower()


@pytest.mark.parametrize("answer,expected", [
    ({"error": "authorization_pending"}, {"status": "pending", "interval": 5}),
    ({"error": "slow_down"}, {"status": "pending", "interval": 10}),
    ({"error": "expired_token"}, {"status": "error", "error": "The sign-in code expired. Start again."}),
    ({"error": "access_denied"}, {"status": "error", "error": "Sign-in was cancelled on GitHub."}),
])
def test_poll_while_waiting_or_failed(team, monkeypatch, answer, expected):
    monkeypatch.setattr(github_device_flow, "make_http", lambda: github_http([answer])[0])
    assert client.post("/api/sync/sign-in/poll", json={"device_code": "dc", "interval": 5}).json() == expected


def test_poll_success_stores_the_token_safely_and_remembers_the_user(team, monkeypatch, passes):
    monkeypatch.setattr(github_device_flow, "make_http", lambda: github_http([{"access_token": "gho_pat"}])[0])
    body = client.post("/api/sync/sign-in/poll", json={"device_code": "dc"}).json()
    assert body == {"status": "signed_in", "user": {"login": "pat", "role": "member"}}
    assert token_store.load_token() == "api-pat"
    assert sync_state.load()["user"] == {"login": "pat", "role": "member"}
    assert "api-pat" not in settings_store.SETTINGS_FILE.read_text() and "gho_pat" not in str(sync_state.load())
    assert passes == [1]                                           # sync starts at once
    assert client.get("/api/sync/status").json()["signed_in"] is True


def test_poll_refuses_someone_outside_the_organisation(team, monkeypatch):
    monkeypatch.setattr(github_device_flow, "make_http", lambda: github_http([{"access_token": "gho_x"}])[0])
    team.errors["github_sign_in"] = SyncUnauthorized("not_in_org")
    body = client.post("/api/sync/sign-in/poll", json={"device_code": "dc"}).json()
    assert body["status"] == "error" and "organi" in body["error"].lower()
    assert token_store.load_token() is None


def test_poll_without_a_device_code_is_422(team):
    assert client.post("/api/sync/sign-in/poll", json={}).status_code == 422


def test_sign_out_forgets_everything(team):
    sign_in_as()
    sync_state.save({**sync_state.load(), "cursor": 9, "notices": ["x"]})
    assert client.post("/api/sync/sign-out").json() == {"ok": True}
    assert token_store.load_token() is None
    assert sync_state.load() == {"cursor": 0, "user": None, "server": URL, "notices": [], "last_sync": None}
    assert client.get("/api/sync/status").json()["signed_in"] is False


# ─── Upload to team (manual) ─────────────────────────────────────────────────


def test_upload_marks_requested_and_reports_skipped(team, passes):
    sign_in_as()
    a = local("a.xrk", b"a")
    gone = local("gone.xrk", b"g", file=False)
    on_server = local("c.xrk", b"c", remote_rev=4)
    body = client.post("/api/sync/upload", json={"ids": [a["id"], gone["id"], on_server["id"], "nope"]}).json()
    assert body["queued"] == [a["id"]] and set(body["skipped"]) == {gone["id"], on_server["id"], "nope"}
    assert session_store.get_session(a["id"])["upload_requested"] is True
    assert session_store.get_session(gone["id"])["upload_requested"] is False
    assert passes == [1]


def test_upload_needs_sign_in(team):
    a = local()
    res = client.post("/api/sync/upload", json={"ids": [a["id"]]})
    assert res.status_code == 400 and "sign in" in res.json()["detail"].lower()
    assert session_store.get_session(a["id"])["upload_requested"] is False


def test_upload_needs_a_server_address():
    assert client.post("/api/sync/upload", json={"ids": []}).status_code == 400


def test_upload_with_no_ids_is_fine(team):
    sign_in_as()
    assert client.post("/api/sync/upload", json={"ids": []}).json() == {"queued": [], "skipped": []}


def test_upload_body_is_validated(team):
    sign_in_as()
    assert client.post("/api/sync/upload", json={"ids": "a"}).status_code == 422
    assert client.post("/api/sync/upload", json={}).status_code == 422


# ─── Delete for team ─────────────────────────────────────────────────────────


def test_delete_for_team_is_forbidden_for_a_member(team, passes):
    sign_in_as("pat", "member")
    row = local(remote_rev=3)
    res = client.post(f"/api/sessions/{row['id']}/delete-for-team")
    assert res.status_code == 403 and "admin" in res.json()["detail"].lower()
    assert session_store.get_session(row["id"])["pending_delete"] is False and passes == []


def test_delete_for_team_is_forbidden_when_signed_out(team):
    row = local(remote_rev=3)
    assert client.post(f"/api/sessions/{row['id']}/delete-for-team").status_code == 403


def test_delete_for_team_marks_the_row_for_an_admin(team, passes):
    sign_in_as("ada", "admin")
    row = local(remote_rev=3)
    res = client.post(f"/api/sessions/{row['id']}/delete-for-team")
    assert res.status_code == 200 and res.json()["sync_state"] == "deleting"
    assert session_store.get_session(row["id"])["pending_delete"] is True and passes == [1]


def test_delete_for_team_needs_a_session_that_is_on_the_server(team):
    sign_in_as("ada", "admin")
    row = local()
    res = client.post(f"/api/sessions/{row['id']}/delete-for-team")
    assert res.status_code == 400 and "team server" in res.json()["detail"]


def test_delete_for_team_unknown_session_404(team):
    sign_in_as("ada", "admin")
    assert client.post("/api/sessions/nope/delete-for-team").status_code == 404


def test_delete_for_team_never_touches_the_local_file(team):
    sign_in_as("ada", "admin")
    row = local(remote_rev=3)
    client.post(f"/api/sessions/{row['id']}/delete-for-team")
    assert session_store.session_file_path("run.xrk").exists()


# ─── Opening a session that is only on the server ────────────────────────────


@pytest.fixture
def parse(monkeypatch, synthetic_log):
    monkeypatch.setattr("routes.sessions.parse_file", lambda *a, **k: synthetic_log)


def test_load_downloads_a_remote_only_session_first(team, parse, monkeypatch):
    sign_in_as()
    row = local("remote.xrk", b"remote bytes", file=False, remote_rev=2)
    seen = []

    def fake_download(session_id, client, http=None):
        seen.append(session_id)
        path = session_store.session_file_path("remote.xrk")
        path.write_bytes(b"remote bytes")
        session_store.update_session(session_id, from_server=True, local_path=str(path))
        return path

    monkeypatch.setattr(sync_files, "download_session", fake_download)
    res = client.post(f"/api/sessions/{row['id']}/load")
    assert res.status_code == 200 and seen == [row["id"]]
    assert client.get("/api/sessions").json()[0]["sync_state"] == "synced"


def test_load_offline_for_a_remote_only_session_gives_a_clear_error(team, parse):
    sign_in_as()
    row = local("remote.xrk", b"remote bytes", file=False, remote_rev=2)
    team.persistent_errors["blob_url"] = SyncUnreachable("no network")
    res = client.post(f"/api/sessions/{row['id']}/load")
    assert res.status_code == 400 and "internet" in res.json()["detail"].lower()
    assert session_store.get_session(row["id"])["local_path"] is None


def test_load_signed_out_asks_to_sign_in(team, parse):
    row = local("remote.xrk", b"remote bytes", file=False, remote_rev=2)
    res = client.post(f"/api/sessions/{row['id']}/load")
    assert res.status_code == 400 and "sign in" in res.json()["detail"].lower()


def test_load_with_an_expired_token_asks_to_sign_in_again(team, parse):
    sign_in_as()
    row = local("remote.xrk", b"remote bytes", file=False, remote_rev=2)
    team.persistent_errors["blob_url"] = SyncUnauthorized("expired")
    res = client.post(f"/api/sessions/{row['id']}/load")
    assert res.status_code == 400 and "sign in" in res.json()["detail"].lower()


def test_load_of_a_session_with_no_file_and_no_server_link_keeps_the_old_message(parse):
    row = local("gone.xrk", b"g", file=False)
    res = client.post(f"/api/sessions/{row['id']}/load")
    assert res.status_code == 400 and res.json()["detail"] == "Session file not available locally. Pull it first."


def test_a_failed_download_is_reported_not_raised(team, parse, monkeypatch):
    sign_in_as()
    row = local("remote.xrk", b"remote bytes", file=False, remote_rev=2)

    def broken(session_id, client, http=None):
        raise sync_files.DownloadError("The download was interrupted.")

    monkeypatch.setattr(sync_files, "download_session", broken)
    res = client.post(f"/api/sessions/{row['id']}/load")
    assert res.status_code == 400 and res.json()["detail"] == "The download was interrupted."


# ─── Edits trigger a sync ────────────────────────────────────────────────────


def test_a_metadata_edit_and_a_rename_ask_for_a_pass(team, passes, client_with_synthetic_log):
    up = client_with_synthetic_log.post("/api/upload", files={"file": ("run.xrk", b"x" * 20, "application/octet-stream")})
    sid = up.json()["sessionId"]
    passes.clear()
    client_with_synthetic_log.patch(f"/api/sessions/{sid}/metadata", json={"notes": "wet"})
    client_with_synthetic_log.post(f"/api/sessions/{sid}/rename", json={"filename": "Heat 2"})
    assert passes == [1, 1]


# ─── Deleted sessions and restore (admins) ───────────────────────────────────


def deleted_on(team, data=b"gone", **fields):
    row = team.add_remote(data, **fields)
    team.tombstone(row["sha256"])
    return row["sha256"]


def test_an_admin_sees_the_deleted_sessions(team):
    team.role = "admin"
    sign_in_as(role="admin")
    digest = deleted_on(team, filename="old.xrk")
    team.add_remote(b"still here")
    [row] = client.get("/api/sync/deleted").json()["sessions"]
    assert (row["sha256"], row["filename"], row["restorable"]) == (digest, "old.xrk", True)


@pytest.mark.parametrize("who", [None, "member"])
def test_only_an_admin_may_list_or_restore(team, who):
    digest = deleted_on(team)
    if who:
        sign_in_as(role=who)
    assert client.get("/api/sync/deleted").status_code == 403
    assert client.post(f"/api/sync/deleted/{digest}/restore").status_code == 403
    assert team.rows[digest]["deleted_at"]


def test_restore_brings_it_back_and_asks_for_a_pass(team, passes):
    team.role = "admin"
    sign_in_as(role="admin")
    digest = deleted_on(team)
    assert client.post(f"/api/sync/deleted/{digest}/restore").status_code == 200
    assert team.rows[digest]["deleted_at"] is None
    assert passes == [1]


@pytest.mark.parametrize("error, status, words", [
    (SyncUnreachable("down"), 502, "reach"),
    (SyncUnauthorized("invalid_token"), 401, "sign in"),
    (SyncForbidden("admin_only"), 403, "admin"),
    (SyncRejected(410, "blob_gone"), 410, "no longer"),
    (SyncRejected(404, "not_found"), 404, "not on the team server"),
    (SyncRejected(500, "boom"), 502, "server"),
])
def test_restore_failures_are_explained(team, error, status, words):
    sign_in_as(role="admin")
    team.errors["restore_session"] = error
    res = client.post(f"/api/sync/deleted/{'ab' * 32}/restore")
    assert res.status_code == status and words in res.json()["detail"].lower()


def test_an_older_server_without_the_list_is_explained(team):
    sign_in_as(role="admin")
    team.errors["deleted_sessions"] = SyncRejected(405, "Method Not Allowed")
    res = client.get("/api/sync/deleted")
    assert res.status_code == 502 and "server" in res.json()["detail"].lower()


@pytest.mark.parametrize("bad", ["nothex", "AB" * 32, "ab" * 31])
def test_restore_refuses_a_malformed_id_without_calling_the_server(team, bad):
    sign_in_as(role="admin")
    assert client.post(f"/api/sync/deleted/{bad}/restore").status_code == 400
    assert "restore_session" not in team.calls
