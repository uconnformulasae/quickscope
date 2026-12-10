"""Regressions found by code review and by running two laptops against a real server."""

from __future__ import annotations

import threading
import time

import httpx
import pytest
from fastapi.testclient import TestClient

from conftest import FakePullHub
from fake_sync_server import FakeServer, sha
from main import app
from services import (
    session_store, settings_store, sha_backfill, sync_files, sync_loop, sync_runtime, sync_state, token_store,
)
from services.sync_client import (
    SyncClient, SyncConflict, SyncForbidden, SyncRejected, SyncUnauthorized,
)

client = TestClient(app)
URL = "https://sync.example.org"


def local(name="run.xrk", data=b"bytes", file=True, **flags):
    path = session_store.session_file_path(name)
    if file:
        path.write_bytes(data)
    entry = session_store.add_session(
        name, source="manual_upload", local_path=str(path) if file else None, sha256=sha(data),
        event_type="Testing", track_name="Lot", driver_name="Pat")
    if flags:
        session_store.update_session(entry["id"], from_server=True, **flags)
    return session_store.get_session(entry["id"])


def server_only(name="run.xrk", data=b"team bytes", **flags):
    return local(name, data, file=False, remote_rev=3, **flags)


def upload(c, data, name="run.xrk"):
    res = c.post("/api/upload", files={"file": (name, data, "application/octet-stream")})
    assert res.status_code == 200, res.text
    return res.json()["sessionId"]


def set_created(session_id, when):
    rows = session_store._load()
    for r in rows:
        if r["id"] == session_id:
            r["created_at"] = when
    session_store._save(rows)


def files():
    return sorted(p.name for p in session_store.SESSIONS_DIR.iterdir())


# ─── The merge of identical rows never loses the only copy ───────────────────


def test_backfill_merge_keeps_the_only_file_and_the_server_link():
    older = server_only("team.xrk", b"same", driver_name="Sam")
    set_created(older["id"], "2026-01-01T00:00:00+00:00")
    newer = local("usb.xrk", b"same")
    set_created(newer["id"], "2026-02-01T00:00:00+00:00")
    sha_backfill.run_backfill()
    [row] = session_store.list_sessions()
    path = session_store.resolve_session_path(row)
    assert path is not None and path.read_bytes() == b"same"
    assert (row["remote_rev"], row["driver_name"]) == (3, "Sam")
    assert row["filename"] == path.name and row["dirty"] == []


def test_backfill_merge_prefers_the_row_with_the_file_when_neither_is_on_the_server():
    gone = local("gone.xrk", b"same", file=False)
    set_created(gone["id"], "2026-01-01T00:00:00+00:00")
    here = local("here.xrk", b"same")
    set_created(here["id"], "2026-02-01T00:00:00+00:00")
    sha_backfill.run_backfill()
    [row] = session_store.list_sessions()
    assert row["id"] == here["id"] and files() == ["here.xrk"]


# ─── A name shared with a team session that has no file here ─────────────────


def test_uploading_a_different_recording_leaves_the_server_only_row_alone(client_with_synthetic_log):
    team_row = server_only("run.xrk", b"team bytes", driver_name="Sam")
    new_id = upload(client_with_synthetic_log, b"my own bytes")
    assert new_id != team_row["id"]
    kept = session_store.get_session(team_row["id"])
    assert (kept["sha256"], kept["remote_rev"], kept["local_path"]) == (sha(b"team bytes"), 3, None)
    mine = session_store.get_session(new_id)
    assert mine["filename"] == "run_2.xrk" and mine["remote_rev"] is None and mine["driver_name"] != "Sam"
    assert session_store.resolve_session_path(mine).read_bytes() == b"my own bytes"


@pytest.mark.parametrize("name", ["run.xrk", "from-usb.xrk"])
def test_uploading_the_bytes_of_a_server_only_session_attaches_the_file(client_with_synthetic_log, name):
    team_row = server_only("run.xrk", b"team bytes", driver_name="Sam")
    assert upload(client_with_synthetic_log, b"team bytes", name) == team_row["id"]
    [row] = session_store.list_sessions()
    path = session_store.resolve_session_path(row)
    assert path.read_bytes() == b"team bytes" and row["filename"] == path.name == name
    assert row["remote_rev"] == 3 and row["dirty"] == [] and row["driver_name"] == "Sam"


# ─── Logger pulls ────────────────────────────────────────────────────────────


@pytest.fixture
def pull(monkeypatch, fake_keepalive):
    monkeypatch.setattr("routes.sessions.aim_connector.discover_device",
                        lambda: {"ip": "10.0.0.1", "ssid": "AiM-TEST", "device_name": ""})
    monkeypatch.setattr("services.aim_pull_indexer.parse_file", lambda *a, **k: object())
    monkeypatch.setattr("services.aim_pull_indexer.extract_session_info",
                        lambda log, filename: {"metadata": {"venue": "Lime Rock", "driver": "", "vehicle": "CT17"},
                                               "durationMs": 61000, "lapCount": 2})
    monkeypatch.setattr("services.aim_pull_indexer.gps_preview.warm_from_log", lambda *a, **k: None)

    def run(data: bytes, name="a_0001.xrz"):
        hub = FakePullHub([{"filename": name, "size": len(data), "date": "", "hour": ""}], primary_bytes=data)
        monkeypatch.setattr("routes.sessions.get_aim_primary_hub", lambda: hub)
        res = client.post("/api/aim/pull", json={"filenames": [name]}).json()
        assert res["downloaded"] == [name], res
        return res["results"][0]["session_id"]

    return run


def test_pulling_a_different_log_with_a_team_name_makes_its_own_row(pull):
    team_row = server_only("a_0001.xrz", b"t" * 500)
    new_id = pull(b"m" * 500)
    assert new_id != team_row["id"]
    assert session_store.get_session(team_row["id"])["sha256"] == sha(b"t" * 500)
    mine = session_store.get_session(new_id)
    assert mine["filename"] == "a_0001_2.xrz"
    assert session_store.resolve_session_path(mine).read_bytes() == b"m" * 500


def test_pulling_a_log_the_team_already_has_does_not_push_parsed_values_over_theirs(pull):
    team_row = server_only("a_0001.xrz", b"t" * 500, driver_name="Corrected", recorded_at="2026-01-01T10:00:00")
    assert pull(b"t" * 500) == team_row["id"]
    [row] = session_store.list_sessions()
    assert (row["driver_name"], row["recorded_at"], row["dirty"]) == ("Corrected", "2026-01-01T10:00:00", [])
    assert row["index_status"] == "ok" and session_store.resolve_session_path(row) is not None


def test_a_fresh_pull_has_parsed_values_but_no_unsent_edits(pull):
    row = session_store.get_session(pull(b"n" * 500))
    assert (row["track_name"], row["lap_count"], row["dirty"]) == ("Lime Rock", 2, [])


def test_indexing_never_overwrites_a_field_the_user_edited(pull, monkeypatch):
    from services import aim_pull_indexer

    jobs = []
    monkeypatch.setattr(aim_pull_indexer, "enqueue", jobs.append)
    sid = pull(b"n" * 500)
    session_store.update_session(sid, track_name="Typed by me")
    aim_pull_indexer.index_one(jobs[0])
    assert session_store.get_session(sid)["track_name"] == "Typed by me"


@pytest.mark.parametrize("file", [False, True])
def test_the_picker_only_says_downloaded_when_the_file_is_here(monkeypatch, file):
    if file:
        local("a_0001.xrz")
    else:
        server_only("a_0001.xrz")

    class Hub:
        async def list_sessions(self, host=None):  # noqa: ANN001
            return [{"filename": "a_0001.xrz"}]

    monkeypatch.setattr("routes.sessions.aim_connector.discover_device", lambda: {"ip": "10.0.0.1"})
    monkeypatch.setattr("routes.sessions.get_aim_primary_hub", lambda: Hub())
    assert client.get("/api/aim/sessions").json()["sessions"][0]["already_downloaded"] is file


# ─── Sign-in refusals, as the real client raises them ────────────────────────


@pytest.mark.parametrize("status,detail,words", [
    (401, "invalid_ticket", "UConn"),
    (400, "bad_service", "Update QuickScope"),
    (403, "disabled", "disabled"),
    (502, "cas_unavailable", "UConn"),
])
def test_a_refused_sign_in_is_explained(monkeypatch, status, detail, words):
    settings_store.update({"sync_server_url": URL})

    def handler(request):
        if request.url.path == "/v1/meta":
            return httpx.Response(200, json={"cas_server_url": "https://login.uconn.edu/cas"})
        return httpx.Response(status, json={"detail": detail})

    monkeypatch.setattr(sync_runtime, "make_client", lambda url, token: SyncClient(
        url, token, httpx.Client(transport=httpx.MockTransport(handler))))
    state = client.post("/api/sync/sign-in/start").json()["state"]
    client.get("/api/sync/cas/callback", params={"state": state, "ticket": "ST-1-pat"})
    body = client.post("/api/sync/sign-in/poll", json={"state": state}).json()
    assert body["status"] == "error" and words in body["error"] and detail not in body["error"].split()


# ─── A token only ever goes to the server that issued it ─────────────────────


def sign_in(monkeypatch, url, fake):
    settings_store.update({"sync_server_url": url})
    monkeypatch.setattr(sync_runtime, "make_client", lambda u, t: fake)
    monkeypatch.setattr(sync_runtime, "request_pass", lambda: None)
    state = client.post("/api/sync/sign-in/start").json()["state"]
    client.get("/api/sync/cas/callback", params={"state": state, "ticket": "ST-1-pat"})
    assert client.post("/api/sync/sign-in/poll", json={"state": state}).json()["status"] == "signed_in"


def test_changing_the_address_does_not_send_the_old_token_there(monkeypatch):
    sign_in(monkeypatch, URL, FakeServer())
    settings_store.update({"sync_server_url": "https://typo.example.net"})
    assert sync_runtime.current_client() is None
    assert client.get("/api/sync/status").json()["signed_in"] is False


def test_correcting_a_mistyped_address_loses_nothing(monkeypatch):
    sign_in(monkeypatch, URL, FakeServer())
    sync_state.save({**sync_state.load(), "cursor": 9})
    row = local(remote_rev=3)
    session_store.update_session(row["id"], notes="unsent")
    settings_store.update({"sync_server_url": "https://typo.example.net"})
    settings_store.update({"sync_server_url": URL})
    assert sync_runtime.current_client() is not None and sync_state.load()["cursor"] == 9
    assert session_store.get_session(row["id"])["dirty"] == ["notes"]


@pytest.mark.parametrize("sign_out_first", [False, True])
def test_signing_in_to_another_server_starts_from_nothing(monkeypatch, sign_out_first):
    sign_in(monkeypatch, URL, FakeServer())
    sync_state.save({**sync_state.load(), "cursor": 9})
    mine = local("mine.xrk", b"mine", remote_rev=3, upload_requested=False)
    server_only("theirs.xrk", b"theirs")
    if sign_out_first:
        client.post("/api/sync/sign-out")
    sign_in(monkeypatch, "https://new.example.net", FakeServer())
    [row] = session_store.list_sessions()
    assert row["id"] == mine["id"] and row["remote_rev"] is None and files() == ["mine.xrk"]
    assert sync_state.load()["cursor"] == 0


# ─── One bad answer neither hangs sync nor blocks the other work ─────────────


@pytest.mark.parametrize("response", [
    httpx.Response(200, text="<html>hello</html>"),
    httpx.Response(200, json=["not", "an", "object"]),
    httpx.Response(301, headers={"location": "https://elsewhere.example/"}),
])
def test_an_answer_that_is_not_from_a_team_server_is_a_sync_error(response):
    c = SyncClient(URL, "t", httpx.Client(transport=httpx.MockTransport(lambda r: response)))
    with pytest.raises(SyncRejected):
        c.meta()


def test_an_unexpected_crash_does_not_leave_sync_stuck_on_syncing():
    class Broken(FakeServer):
        def meta(self):
            raise RuntimeError("boom")

    runner = sync_loop.SyncRunner(lambda: Broken(), is_blocked=lambda: False, backfill_done=lambda: True)
    result = runner.run_once()
    assert result.stopped == "error"
    assert runner.status()["state"] == "offline" and runner.delay > 10


def test_one_rejected_edit_does_not_block_the_rest():
    server = FakeServer(role="admin")
    bad = server.add_remote(b"bad", filename="bad.xrk")
    gone = server.add_remote(b"gone", filename="gone.xrk")
    sync_loop.run_pass(server)
    rows = {r["sha256"]: r for r in session_store.list_sessions()}
    session_store.update_session(rows[bad["sha256"]]["id"], notes="refused")
    session_store.update_session(rows[gone["sha256"]]["id"], pending_delete=True)
    server.persistent_errors["patch_session"] = SyncRejected(422, "no")
    first = sync_loop.run_pass(server)
    sync_loop.run_pass(server)
    assert first.stopped is None and first.deleted == 1
    assert session_store.get_session(rows[bad["sha256"]]["id"])["dirty"] == ["notes"]
    assert len([n for n in sync_state.load()["notices"] if "bad.xrk" in n]) == 1


@pytest.mark.parametrize("method,error", [
    ("put_blob", OSError("locked")),
    ("put_session", SyncConflict("blob_missing")),
    ("put_blob", SyncRejected(400, "no")),
])
def test_one_failed_upload_does_not_block_the_rest(method, error):
    server = FakeServer()
    a = local("a.xrk", b"a", upload_requested=True)
    b = local("b.xrk", b"b", upload_requested=True)
    server.errors[method] = error
    result = sync_loop.run_pass(server)
    assert result.stopped is None and result.uploaded == 1
    assert session_store.get_session(a["id"])["upload_requested"] is True
    assert session_store.get_session(b["id"])["remote_rev"] is not None


def test_one_failed_delete_does_not_block_the_next():
    server = FakeServer(role="admin")
    server.add_remote(b"a", filename="a.xrk")
    server.add_remote(b"b", filename="b.xrk")
    sync_loop.run_pass(server)
    for r in session_store.list_sessions():
        session_store.update_session(r["id"], pending_delete=True)
    server.errors["delete_session"] = SyncRejected(400, "no")
    result = sync_loop.run_pass(server)
    assert result.stopped is None and result.deleted == 1


# ─── Downloads ───────────────────────────────────────────────────────────────


class Links:
    def __init__(self):
        self.asked = 0

    def blob_url(self, digest):
        self.asked += 1
        return f"https://files.example/{digest}"


def store(contents: dict, delay=0.0):
    def handler(request):
        digest = request.url.path.rsplit("/", 1)[1]

        def stream():
            data = contents[digest]
            for i in range(0, len(data), 1000):
                time.sleep(delay)
                yield data[i:i + 1000]

        return httpx.Response(200, content=stream())

    return httpx.Client(transport=httpx.MockTransport(handler))


def together(*calls):
    out, errors = [], []

    def run(call):
        try:
            out.append(call())
        except Exception as exc:  # noqa: BLE001
            errors.append(exc)

    threads = [threading.Thread(target=run, args=(c,)) for c in calls]
    for t in threads:
        t.start()
    for t in threads:
        t.join(20)
    assert errors == []
    return out


def test_two_sessions_with_one_name_download_side_by_side():
    one, two = b"1" * 8000, b"2" * 8000
    a, b = server_only("run.xrk", one), server_only("run.xrk", two)
    http = store({sha(one): one, sha(two): two}, delay=0.01)
    together(lambda: sync_files.download_session(a["id"], Links(), http=http),
             lambda: sync_files.download_session(b["id"], Links(), http=http))
    for row, data in ((a, one), (b, two)):
        assert session_store.resolve_session_path(session_store.get_session(row["id"])).read_bytes() == data
    assert files() == ["run.xrk", "run_2.xrk"]


def test_opening_one_session_twice_at_once_downloads_it_once():
    data = b"1" * 8000
    row = server_only("run.xrk", data)
    links, http = Links(), store({sha(data): data}, delay=0.01)
    paths = together(lambda: sync_files.download_session(row["id"], links, http=http),
                     lambda: sync_files.download_session(row["id"], links, http=http))
    assert paths[0] == paths[1] and links.asked == 1 and files() == ["run.xrk"]


def test_the_open_session_carries_the_name_the_download_was_saved_under(monkeypatch, synthetic_log):
    local("run.xrk", b"someone else")
    row = server_only("run.xrk", b"team bytes")
    seen = []
    monkeypatch.setattr("routes.sessions.parse_file", lambda *a, **k: synthetic_log)
    monkeypatch.setattr(sync_runtime, "current_client", lambda: Links())
    real = sync_files.download_session
    monkeypatch.setattr(sync_files, "download_session",
                        lambda sid, c: real(sid, c, http=store({sha(b"team bytes"): b"team bytes"})))
    res = client.post(f"/api/sessions/{row['id']}/load")
    assert res.status_code == 200, res.text
    from state import state

    seen.append(state.filename)
    assert seen == ["run_2.xrk"]


def test_a_copy_left_on_disk_is_reused_without_signing_in(monkeypatch, synthetic_log):
    """After a team delete and restore the file is still here; no second copy, no network."""
    session_store.session_file_path("run.xrk").write_bytes(b"team bytes")
    row = server_only("run.xrk", b"team bytes")
    monkeypatch.setattr("routes.sessions.parse_file", lambda *a, **k: synthetic_log)
    res = client.post(f"/api/sessions/{row['id']}/load")
    assert res.status_code == 200, res.text
    got = session_store.get_session(row["id"])
    assert files() == ["run.xrk"] and got["local_path"] == str(session_store.session_file_path("run.xrk"))
    assert got["dirty"] == []


def test_a_same_named_file_with_other_bytes_is_not_reused(synthetic_log):
    session_store.session_file_path("run.xrk").write_bytes(b"not the team's")
    row = server_only("run.xrk", b"team bytes")
    res = client.post(f"/api/sessions/{row['id']}/load")
    assert res.status_code == 400 and session_store.get_session(row["id"])["local_path"] is None
