import json

import httpx
import pytest

from services.sync_client import (
    SyncClient, SyncConflict, SyncForbidden, SyncRejected, SyncUnauthorized, SyncUnreachable,
)

BASE = "https://sync.example.org"
SHA = "ab" * 32


def client_with(handler, token="tok-1", base=BASE):
    seen = []

    def wrapped(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return handler(request)

    return SyncClient(base, token, httpx.Client(transport=httpx.MockTransport(wrapped))), seen


def ok(body):
    return lambda request: httpx.Response(200, json=body)


def test_meta_sends_no_token_and_a_three_second_timeout():
    c, seen = client_with(ok({"server_version": "1", "min_client_version": "0.0.0", "cas_server_url": "https://login.uconn.edu/cas"}))
    assert c.meta()["cas_server_url"] == "https://login.uconn.edu/cas"
    req = seen[0]
    assert (req.method, str(req.url)) == ("GET", f"{BASE}/v1/meta")
    assert "authorization" not in req.headers
    assert req.extensions["timeout"]["read"] == 3 and req.extensions["timeout"]["connect"] == 3


def test_cas_sign_in_posts_the_ticket_and_address_without_authorization():
    c, seen = client_with(ok({"api_token": "t", "expires_at": "x", "user": {"login": "pat12345", "role": "member"}}), token=None)
    assert c.cas_sign_in("ST-1-abc", "http://localhost:5/api/sync/cas/callback?state=x")["user"]["login"] == "pat12345"
    req = seen[0]
    assert (req.method, req.url.path, json.loads(req.content)) == (
        "POST", "/v1/auth/cas", {"ticket": "ST-1-abc", "service": "http://localhost:5/api/sync/cas/callback?state=x"})
    assert "authorization" not in req.headers


def test_changes_uses_since_and_limit_with_the_token():
    c, seen = client_with(ok({"changes": [], "next_since": 5, "more": False}))
    assert c.changes(5, limit=100)["next_since"] == 5
    req = seen[0]
    assert req.url.path == "/v1/changes" and dict(req.url.params) == {"since": "5", "limit": "100"}
    assert req.headers["authorization"] == "Bearer tok-1"


def test_put_blob_streams_the_file_and_reports_whether_it_existed(tmp_path):
    f = tmp_path / "a.xrk"
    f.write_bytes(b"0123456789" * 1000)
    c, seen = client_with(ok({"exists": False}))
    assert c.put_blob(SHA, f) is False
    req = seen[0]
    assert (req.method, req.url.path) == ("PUT", f"/v1/blobs/{SHA}")
    assert req.headers["content-length"] == "10000"
    assert b"".join([req.content]) == b"0123456789" * 1000
    c2, _ = client_with(ok({"exists": True}))
    assert c2.put_blob(SHA, f) is True


def test_put_blob_does_not_load_the_file_into_memory(tmp_path):
    f = tmp_path / "a.xrk"
    f.write_bytes(b"x" * 5000)
    sent = {}

    class RecordingHttp:
        def request(self, method, url, **kwargs):
            sent.update(kwargs)
            return httpx.Response(200, json={"exists": False}, request=httpx.Request(method, url))

    SyncClient(BASE, "tok-1", RecordingHttp()).put_blob(SHA, f)
    assert not isinstance(sent["content"], (bytes, bytearray, str))  # a chunk iterator, read as it is sent
    assert b"".join(sent["content"]) == b"x" * 5000


def test_blob_url_returns_the_redirect_target_without_following_it():
    def handler(request):
        return httpx.Response(302, headers={"location": "https://r2.example/blobs/x?sig=1"})

    c, seen = client_with(handler)
    assert c.blob_url(SHA) == "https://r2.example/blobs/x?sig=1"
    assert len(seen) == 1 and seen[0].url.path == f"/v1/blobs/{SHA}"


def test_blob_url_for_a_missing_blob_is_a_rejection():
    c, _ = client_with(lambda r: httpx.Response(404, json={"detail": "not_found"}))
    with pytest.raises(SyncRejected) as exc:
        c.blob_url(SHA)
    assert exc.value.status == 404 and exc.value.detail == "not_found"


def test_session_calls_use_the_right_methods_paths_and_bodies():
    c, seen = client_with(ok({"sha256": SHA, "rev": 3}))
    assert c.put_session(SHA, {"filename": "a.xrk", "size_bytes": 5})["rev"] == 3
    assert c.patch_session(SHA, {"notes": "x"})["rev"] == 3
    assert c.delete_session(SHA)["rev"] == 3
    assert c.restore_session(SHA)["rev"] == 3
    assert [(r.method, r.url.path) for r in seen] == [
        ("PUT", f"/v1/sessions/{SHA}"), ("PATCH", f"/v1/sessions/{SHA}"),
        ("DELETE", f"/v1/sessions/{SHA}"), ("POST", f"/v1/sessions/{SHA}/restore"),
    ]
    assert json.loads(seen[0].content) == {"filename": "a.xrk", "size_bytes": 5}
    assert json.loads(seen[1].content) == {"notes": "x"}


def test_a_trailing_slash_on_the_base_url_is_ignored():
    c, seen = client_with(ok({"changes": [], "next_since": 0, "more": False}), base=BASE + "/")
    c.changes(0)
    assert str(seen[0].url).startswith(f"{BASE}/v1/changes")


@pytest.mark.parametrize("error", [
    httpx.ConnectError("refused"), httpx.ConnectTimeout("slow"), httpx.ReadTimeout("slow"),
    httpx.RemoteProtocolError("dropped"), httpx.WriteError("broken pipe"),
])
def test_network_failures_are_unreachable(error):
    def handler(request):
        raise error

    c, _ = client_with(handler)
    with pytest.raises(SyncUnreachable):
        c.changes(0)


def test_401_403_409_and_other_errors_are_mapped():
    def status(code, body):
        return client_with(lambda r: httpx.Response(code, json=body))[0]

    with pytest.raises(SyncUnauthorized):
        status(401, {"detail": "invalid_token"}).changes(0)
    with pytest.raises(SyncForbidden) as forbidden:
        status(403, {"detail": "admin_only"}).delete_session(SHA)
    assert forbidden.value.detail == "admin_only"
    with pytest.raises(SyncConflict) as conflict:
        status(409, {"detail": "blob_missing"}).put_session(SHA, {})
    assert conflict.value.detail == "blob_missing"
    with pytest.raises(SyncRejected) as rejected:
        status(413, {"detail": "too_large"}).changes(0)
    assert (rejected.value.status, rejected.value.detail) == (413, "too_large")
    with pytest.raises(SyncRejected) as server_error:
        client_with(lambda r: httpx.Response(500, text="boom"))[0].changes(0)
    assert server_error.value.status == 500


def test_validation_errors_become_readable_details():
    body = {"detail": [{"loc": ["body", "filename"], "msg": "String should have at least 1 character"}]}
    c, _ = client_with(lambda r: httpx.Response(422, json=body))
    with pytest.raises(SyncRejected) as exc:
        c.patch_session(SHA, {"filename": ""})
    assert "at least 1 character" in exc.value.detail


def test_a_missing_token_is_unauthorized_before_any_request():
    c, seen = client_with(ok({}), token=None)
    with pytest.raises(SyncUnauthorized):
        c.changes(0)
    assert seen == []


def test_deleted_sessions_returns_the_list():
    c, seen = client_with(ok({"sessions": [{"sha256": SHA, "restorable": True}]}))
    assert c.deleted_sessions() == [{"sha256": SHA, "restorable": True}]
    assert (seen[0].method, seen[0].url.path) == ("GET", "/v1/sessions/deleted")


def test_a_deleted_list_without_a_list_is_rejected():
    c, _ = client_with(ok({"hello": "world"}))
    with pytest.raises(SyncRejected):
        c.deleted_sessions()


def test_activity_asks_for_the_page_before_an_id():
    c, seen = client_with(ok({"entries": [], "more": False}))
    assert c.activity(before=9) == {"entries": [], "more": False}
    assert (seen[0].method, seen[0].url.path, seen[0].url.params["before"]) == ("GET", "/v1/activity", "9")


def test_an_activity_answer_without_entries_is_rejected():
    c, _ = client_with(ok({"hello": "world"}))
    with pytest.raises(SyncRejected):
        c.activity()
