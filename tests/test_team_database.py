"""Team database: event type and weather, required details on upload, who may edit,
"add to this computer" and the faster refresh."""

import pytest
from fastapi.testclient import TestClient

from fake_sync_server import FakeServer, sha
from main import app
from services import session_store, sync_loop, sync_state
from test_sync_routes import URL, local, passes, sign_in_as, team  # noqa: F401 (fixtures)

client = TestClient(app)
DETAILS = {"event_type": "Endurance", "track_name": "Lot", "driver_name": "Pat"}


def pull(server):
    sync_loop.run_pass(server)


def bare(name="run.xrk", data=b"bytes"):
    """A local session with no details yet."""
    row = local(name, data)
    return session_store.update_session(row["id"], from_server=True, event_type="", track_name="", driver_name="")


# ─── New fields arrive from the server ───────────────────────────────────────


def test_event_type_weather_and_uploader_come_down_with_a_pull():
    server = FakeServer()
    server.add_remote(b"r", event_type="Skidpad", weather="Wet", uploaded_by="sam")
    pull(server)
    [row] = session_store.list_sessions()
    assert (row["event_type"], row["weather"], row["uploaded_by"]) == ("Skidpad", "Wet", "sam")


def test_event_type_and_weather_go_up_as_edits():
    server = FakeServer()
    digest = server.add_remote(b"r", **DETAILS)["sha256"]
    pull(server)
    [row] = session_store.list_sessions()
    session_store.update_session(row["id"], weather="Damp")
    pull(server)
    assert server.rows[digest]["weather"] == "Damp"


# ─── Upload needs the details ────────────────────────────────────────────────


def test_upload_with_details_saves_them_and_queues(team, passes):
    sign_in_as()
    a, b = bare("a.xrk", b"a"), bare("b.xrk", b"b")
    body = client.post("/api/sync/upload", json={"ids": [a["id"], b["id"]],
                                                 "details": {**DETAILS, "weather": "Dry", "vehicle_name": "CT17"}})
    assert body.status_code == 200 and body.json()["queued"] == [a["id"], b["id"]]
    for s in (a, b):
        row = session_store.get_session(s["id"])
        assert row["upload_requested"] is True
        assert (row["event_type"], row["track_name"], row["driver_name"], row["weather"], row["vehicle_name"]) == (
            "Endurance", "Lot", "Pat", "Dry", "CT17")


@pytest.mark.parametrize("missing", ["event_type", "track_name", "driver_name"])
def test_upload_without_a_required_detail_is_refused_and_nothing_queues(team, missing):
    sign_in_as()
    a = bare()
    res = client.post("/api/sync/upload", json={"ids": [a["id"]], "details": {**DETAILS, missing: " "}})
    assert res.status_code == 422 and "required" in res.json()["detail"].lower()
    row = session_store.get_session(a["id"])
    assert row["upload_requested"] is False and row["track_name"] == ""


def test_details_already_on_the_session_are_enough(team):
    sign_in_as()
    a = bare()
    session_store.update_session(a["id"], **DETAILS)
    assert client.post("/api/sync/upload", json={"ids": [a["id"]]}).json()["queued"] == [a["id"]]


@pytest.mark.parametrize("field,bad", [("event_type", "=cmd"), ("weather", "<b>")])
def test_upload_refuses_unknown_event_types_and_weather(team, field, bad):
    sign_in_as()
    a = local()
    res = client.post("/api/sync/upload", json={"ids": [a["id"]], "details": {**DETAILS, field: bad}})
    assert res.status_code == 422


def test_a_queued_session_without_details_is_not_sent_and_says_why():
    server = FakeServer()
    a = bare()
    session_store.update_session(a["id"], from_server=True, upload_requested=True)   # queued by an older version
    pull(server)
    assert server.rows == {}
    assert session_store.get_session(a["id"])["upload_requested"] is False
    assert any("event type" in n.lower() for n in sync_state.load()["notices"])


# ─── Editing details ─────────────────────────────────────────────────────────


@pytest.mark.parametrize("field,value", [("event_type", "Autocross"), ("weather", "Wet"), ("weather", "")])
def test_metadata_route_accepts_the_new_fields(field, value):
    a = local()
    res = client.patch(f"/api/sessions/{a['id']}/metadata", json={field: value})
    assert res.status_code == 200 and res.json()[field] == value


@pytest.mark.parametrize("field,bad", [("event_type", "x" * 41), ("weather", "<script>")])
def test_metadata_route_refuses_unknown_values(field, bad):
    a = local()
    assert client.patch(f"/api/sessions/{a['id']}/metadata", json={field: bad}).status_code == 422


def team_row(uploaded_by):
    server = FakeServer()
    server.add_remote(b"t", **DETAILS, uploaded_by=uploaded_by)
    pull(server)
    return session_store.list_sessions()[0]


def test_someone_elses_team_session_cannot_be_edited_here(team):
    sign_in_as("pat")
    row = team_row("sam")
    res = client.patch(f"/api/sessions/{row['id']}/metadata", json={"notes": "mine"})
    assert res.status_code == 403
    assert session_store.get_session(row["id"])["dirty"] == []


@pytest.mark.parametrize("login,role", [("pat", "member"), ("ada", "admin")])
def test_the_uploader_or_an_admin_can_edit_a_team_session(team, login, role):
    sign_in_as(login, role)
    row = team_row("pat")
    assert client.patch(f"/api/sessions/{row['id']}/metadata", json={"notes": "ok"}).status_code == 200


def test_required_details_of_a_team_session_cannot_be_blanked(team):
    sign_in_as("pat")
    row = team_row("pat")
    assert client.patch(f"/api/sessions/{row['id']}/metadata", json={"driver_name": ""}).status_code == 422


def test_a_refused_edit_stops_retrying_and_says_why():
    server = FakeServer()
    digest = server.add_remote(b"t", **DETAILS, uploaded_by="sam")["sha256"]
    pull(server)
    [row] = session_store.list_sessions()
    session_store.update_session(row["id"], notes="sneaky")
    pull(server)
    assert server.rows[digest]["notes"] == ""
    assert session_store.get_session(row["id"])["dirty"] == []
    assert any("only" in n.lower() for n in sync_state.load()["notices"])


# ─── Add to this computer ────────────────────────────────────────────────────


def test_add_to_this_computer_downloads_without_opening(team, monkeypatch):
    sign_in_as()
    digest = team.add_remote(b"remote bytes", **DETAILS)["sha256"]
    pull(team)
    [row] = session_store.list_sessions()
    from services import sync_files

    def fake_download(session_id, _client):
        path = session_store.session_file_path("remote.xrk")
        path.write_bytes(b"remote bytes")
        session_store.attach_file(session_id, path)
        return path

    monkeypatch.setattr(sync_files, "download_session", fake_download)
    res = client.post(f"/api/sync/download/{row['id']}")
    assert res.status_code == 200 and res.json()["sync_state"] == "synced"
    assert session_store.get_session(row["id"])["sha256"] == digest


def test_add_to_this_computer_needs_sign_in(team):
    team.add_remote(b"remote bytes", **DETAILS)
    pull(team)
    [row] = session_store.list_sessions()
    assert client.post(f"/api/sync/download/{row['id']}").status_code == 400


def test_add_to_this_computer_unknown_session_is_404(team):
    sign_in_as()
    assert client.post("/api/sync/download/nope").status_code == 404


# ─── Refresh ─────────────────────────────────────────────────────────────────


def test_the_app_checks_the_team_server_every_ten_seconds():
    runner = sync_loop.SyncRunner(lambda: None)
    assert runner.delay == 10.0


# ─── Your own event type and weather ─────────────────────────────────────────


@pytest.mark.parametrize("field,typed,saved", [
    ("event_type", "  Drag\t  race\u200b ", "Drag race"), ("weather", "Sunny", "Sunny"),
    ("event_type", "endurance", "Endurance"), ("weather", "WET", "Wet"),
])
def test_your_own_values_are_cleaned_and_saved(field, typed, saved):
    a = local()
    res = client.patch(f"/api/sessions/{a['id']}/metadata", json={field: typed})
    assert res.status_code == 200 and res.json()[field] == saved
