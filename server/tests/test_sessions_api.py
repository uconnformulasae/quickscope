import hashlib
import threading
from datetime import datetime

import pytest
from sqlalchemy import text

META = dict(size_bytes=10, filename="run.xrk", track_name="Lime Rock", driver_name="Pat",
            vehicle_name="CT17", recorded_at="2026-10-09T20:17:51", duration_s=61.5, lap_count=3, notes="hello")


def sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def sign_in(client, github, engine, login, role="member"):
    token = f"gh-{login}"
    github.add_user(token, login)
    res = client.post("/v1/auth/github", json={"github_token": token})
    if role != "member":
        with engine.begin() as c:
            c.execute(text("update users set role = :r where github_login = :l"), {"r": role, "l": login})
    return {"Authorization": f"Bearer {res.json()['api_token']}"}


@pytest.fixture
def member(client, github, engine):
    return sign_in(client, github, engine, "pat")


@pytest.fixture
def other(client, github, engine):
    return sign_in(client, github, engine, "sam")


@pytest.fixture
def admin(client, github, engine):
    return sign_in(client, github, engine, "ada", "admin")


def upload(client, headers, data=b"session bytes"):
    assert client.put(f"/v1/blobs/{sha(data)}", content=data, headers=headers).status_code == 200
    return sha(data)


def create(client, headers, data=b"session bytes", **over):
    digest = upload(client, headers, data)
    res = client.put(f"/v1/sessions/{digest}", json={**META, **over}, headers=headers)
    assert res.status_code == 200, res.text
    return digest, res.json()


def changes(client, headers, since=0, limit=500):
    return client.get("/v1/changes", params={"since": since, "limit": limit}, headers=headers).json()


def test_put_requires_the_blob(client, member):
    res = client.put(f"/v1/sessions/{sha(b'never uploaded')}", json=META, headers=member)
    assert res.status_code == 409 and res.json()["detail"] == "blob_missing"


def test_put_creates_a_row_with_uploader_and_rev(client, member):
    digest, row = create(client, member)
    assert row["sha256"] == digest and row["uploaded_by"] == "pat" and row["rev"] == 1
    assert (row["filename"], row["track_name"], row["driver_name"], row["vehicle_name"]) == (
        "run.xrk", "Lime Rock", "Pat", "CT17")
    assert (row["recorded_at"], row["duration_s"], row["lap_count"], row["notes"], row["size_bytes"]) == (
        "2026-10-09T20:17:51", 61.5, 3, "hello", 10)
    assert row["deleted_at"] is None and row["created_at"] and row["updated_at"]


def test_put_twice_returns_the_existing_row_unchanged(client, member, other):
    digest, first = create(client, member)
    again = client.put(f"/v1/sessions/{digest}", json={**META, "notes": "someone else's", "filename": "x.xrk"}, headers=other)
    assert again.status_code == 200 and again.json() == first
    assert changes(client, member)["next_since"] == 1  # no new revision


def test_put_of_a_deleted_session_returns_it_still_deleted(client, member, admin):
    digest, _ = create(client, member)
    client.delete(f"/v1/sessions/{digest}", headers=admin)
    again = client.put(f"/v1/sessions/{digest}", json=META, headers=member)
    assert again.status_code == 200 and again.json()["deleted_at"] is not None


def test_put_validates_the_body(client, member):
    digest = upload(client, member)
    for bad in ({"filename": ""}, {"size_bytes": 0}, {"lap_count": -1}, {"duration_s": -1.0},
                {"recorded_at": "last tuesday"}, {"bogus": 1}, {"notes": "n" * 10_001}):
        assert client.put(f"/v1/sessions/{digest}", json={**META, **bad}, headers=member).status_code == 422, bad


def test_recorded_at_keeps_its_wall_clock_and_drops_any_zone(client, member):
    _, row = create(client, member, recorded_at="2026-10-09T20:17:51+02:00")
    assert row["recorded_at"] == "2026-10-09T20:17:51"


def test_patch_sets_fields_and_bumps_rev(client, member, other):
    digest, row = create(client, member)
    res = client.patch(f"/v1/sessions/{digest}", json={"notes": "wet", "driver_name": "Sam"}, headers=other)
    assert res.status_code == 200
    body = res.json()
    assert (body["notes"], body["driver_name"], body["rev"]) == ("wet", "Sam", 2)
    assert body["uploaded_by"] == "pat" and body["track_name"] == "Lime Rock"
    assert body["updated_at"] >= row["updated_at"]


def test_patch_with_no_change_keeps_rev(client, member):
    digest, row = create(client, member)
    res = client.patch(f"/v1/sessions/{digest}", json={"notes": "hello"}, headers=member)
    assert res.status_code == 200 and res.json()["rev"] == row["rev"]
    assert client.patch(f"/v1/sessions/{digest}", json={}, headers=member).json()["rev"] == row["rev"]


def test_patch_can_clear_nullable_fields(client, member):
    digest, _ = create(client, member)
    body = client.patch(f"/v1/sessions/{digest}", json={"recorded_at": None, "duration_s": None, "lap_count": None}, headers=member).json()
    assert (body["recorded_at"], body["duration_s"], body["lap_count"]) == (None, None, None)


def test_patch_unknown_field_422(client, member):
    digest, _ = create(client, member)
    for bad in ({"sha256": "x"}, {"rev": 9}, {"deleted_at": None}, {"uploaded_by": "x"}, {"size_bytes": 5}, {"notes": None}):
        assert client.patch(f"/v1/sessions/{digest}", json=bad, headers=member).status_code == 422, bad


def test_patch_unknown_session_404_and_deleted_409(client, member, admin):
    assert client.patch(f"/v1/sessions/{'0' * 64}", json={"notes": "x"}, headers=member).status_code == 404
    digest, _ = create(client, member)
    client.delete(f"/v1/sessions/{digest}", headers=admin)
    res = client.patch(f"/v1/sessions/{digest}", json={"notes": "x"}, headers=member)
    assert res.status_code == 409 and res.json()["detail"] == "deleted"


def test_member_cannot_delete_even_their_own_upload(client, member):
    digest, _ = create(client, member)
    assert client.delete(f"/v1/sessions/{digest}", headers=member).status_code == 403
    assert changes(client, member)["changes"][0]["deleted_at"] is None


def test_admin_delete_sets_a_tombstone_and_a_new_rev(client, member, admin):
    digest, _ = create(client, member)
    res = client.delete(f"/v1/sessions/{digest}", headers=admin)
    assert res.status_code == 200
    body = res.json()
    assert body["deleted_at"] is not None and body["rev"] == 2


def test_delete_twice_is_ok_and_unknown_is_404(client, member, admin):
    digest, _ = create(client, member)
    first = client.delete(f"/v1/sessions/{digest}", headers=admin).json()
    second = client.delete(f"/v1/sessions/{digest}", headers=admin)
    assert second.status_code == 200 and second.json() == first
    assert client.delete(f"/v1/sessions/{'0' * 64}", headers=admin).status_code == 404


def test_restore_is_admin_only(client, member, admin):
    digest, _ = create(client, member)
    client.delete(f"/v1/sessions/{digest}", headers=admin)
    assert client.post(f"/v1/sessions/{digest}/restore", headers=member).status_code == 403


def test_restore_clears_the_tombstone_with_a_new_rev(client, member, admin):
    digest, _ = create(client, member)
    client.delete(f"/v1/sessions/{digest}", headers=admin)
    res = client.post(f"/v1/sessions/{digest}/restore", headers=admin)
    assert res.status_code == 200 and res.json()["deleted_at"] is None and res.json()["rev"] == 3
    assert client.post(f"/v1/sessions/{digest}/restore", headers=admin).json()["rev"] == 3  # not deleted: unchanged


def test_restore_after_the_blob_is_gone_is_410(client, member, admin, blob_store):
    digest, _ = create(client, member)
    client.delete(f"/v1/sessions/{digest}", headers=admin)
    blob_store.delete(digest)
    res = client.post(f"/v1/sessions/{digest}/restore", headers=admin)
    assert res.status_code == 410
    assert client.get("/v1/changes", params={"since": 0}, headers=member).json()["changes"][0]["deleted_at"] is not None


def test_restore_unknown_session_404(client, admin):
    assert client.post(f"/v1/sessions/{'0' * 64}/restore", headers=admin).status_code == 404


def test_changes_are_ordered_by_rev_and_include_tombstones(client, member, admin):
    a, _ = create(client, member, b"aaa")
    b, _ = create(client, member, b"bbb")
    client.delete(f"/v1/sessions/{a}", headers=admin)
    body = changes(client, member)
    assert [(r["sha256"], r["rev"]) for r in body["changes"]] == [(b, 2), (a, 3)]
    assert body["changes"][1]["deleted_at"] is not None
    assert body["next_since"] == 3 and body["more"] is False
    assert changes(client, member, since=2)["changes"][0]["sha256"] == a


def test_changes_pagination_boundary(client, member):
    for i in range(3):
        create(client, member, f"file {i}".encode())
    exact = changes(client, member, limit=3)
    assert len(exact["changes"]) == 3 and exact["more"] is False and exact["next_since"] == 3
    empty = changes(client, member, since=exact["next_since"], limit=3)
    assert empty["changes"] == [] and empty["more"] is False and empty["next_since"] == 3


def test_changes_more_is_true_while_rows_remain(client, member):
    for i in range(5):
        create(client, member, f"file {i}".encode())
    first = changes(client, member, limit=2)
    assert [r["rev"] for r in first["changes"]] == [1, 2] and first["more"] is True and first["next_since"] == 2
    second = changes(client, member, since=first["next_since"], limit=2)
    assert [r["rev"] for r in second["changes"]] == [3, 4] and second["more"] is True
    third = changes(client, member, since=second["next_since"], limit=2)
    assert [r["rev"] for r in third["changes"]] == [5] and third["more"] is False


def test_changes_default_limit_is_500(client, member, engine):
    with engine.begin() as c:
        uid = c.execute(text("select id from users")).scalar()
        c.execute(text("insert into sessions (sha256, size_bytes, filename, uploaded_by, rev) "
                       "select lpad(i::text, 64, '0'), 1, 'f', :u, i from generate_series(1, 501) i"), {"u": uid})
    body = client.get("/v1/changes", headers=member).json()
    assert len(body["changes"]) == 500 and body["more"] is True and body["next_since"] == 500


@pytest.mark.parametrize("params", [{"since": -1}, {"limit": 0}, {"limit": 501}, {"since": "x"}])
def test_changes_parameter_validation_422(client, member, params):
    assert client.get("/v1/changes", params=params, headers=member).status_code == 422


def test_everything_needs_a_token(client):
    assert client.get("/v1/changes").status_code == 401
    assert client.put(f"/v1/sessions/{'0' * 64}", json=META).status_code == 401
    assert client.patch(f"/v1/sessions/{'0' * 64}", json={}).status_code == 401
    assert client.delete(f"/v1/sessions/{'0' * 64}").status_code == 401


def test_bad_sha_in_the_path_is_422(client, member):
    assert client.put("/v1/sessions/nope", json=META, headers=member).status_code == 422


def test_two_uploaders_of_the_same_file_get_one_row(client, member, other):
    digest = upload(client, member)
    results = []

    def put(headers):
        results.append(client.put(f"/v1/sessions/{digest}", json=META, headers=headers))

    threads = [threading.Thread(target=put, args=(h,)) for h in (member, other, member, other)]
    [t.start() for t in threads]
    [t.join() for t in threads]
    assert {r.status_code for r in results} == {200}
    assert len({r.json()["uploaded_by"] for r in results}) == 1  # everyone sees the first uploader
    assert len(changes(client, member)["changes"]) == 1


def test_concurrent_patches_to_one_session_never_lose_the_rev_order(client, member, other):
    digest, _ = create(client, member)
    threads = [threading.Thread(target=lambda i=i: client.patch(
        f"/v1/sessions/{digest}", json={"notes": f"n{i}"}, headers=member if i % 2 else other)) for i in range(8)]
    [t.start() for t in threads]
    [t.join() for t in threads]
    body = changes(client, member)
    assert len(body["changes"]) == 1 and body["changes"][0]["rev"] == body["next_since"]
    assert body["changes"][0]["notes"].startswith("n")


def test_recorded_at_round_trips_without_a_zone(client, member):
    digest, _ = create(client, member, recorded_at="2026-10-09T23:59:59")
    got = changes(client, member)["changes"][0]["recorded_at"]
    assert got == "2026-10-09T23:59:59" and datetime.fromisoformat(got).tzinfo is None


def test_the_deleted_list_is_for_admins_only(client, member):
    assert client.get("/v1/sessions/deleted", headers=member).status_code == 403
    assert client.get("/v1/sessions/deleted").status_code == 401


def test_the_deleted_list_holds_only_deleted_sessions_newest_first(client, member, admin):
    a, _ = create(client, member, b"aaa")
    b, _ = create(client, member, b"bbb")
    create(client, member, b"kept")
    client.delete(f"/v1/sessions/{a}", headers=admin)
    client.delete(f"/v1/sessions/{b}", headers=admin)
    rows = client.get("/v1/sessions/deleted", headers=admin).json()["sessions"]
    assert [r["sha256"] for r in rows] == [b, a]
    assert all(r["deleted_at"] and r["restorable"] is True for r in rows)


def test_the_deleted_list_marks_a_session_whose_file_is_gone(client, member, admin, blob_store):
    digest, _ = create(client, member)
    client.delete(f"/v1/sessions/{digest}", headers=admin)
    blob_store.delete(digest)
    [row] = client.get("/v1/sessions/deleted", headers=admin).json()["sessions"]
    assert row["restorable"] is False


def test_a_restored_session_leaves_the_deleted_list(client, member, admin):
    digest, _ = create(client, member)
    client.delete(f"/v1/sessions/{digest}", headers=admin)
    client.post(f"/v1/sessions/{digest}/restore", headers=admin)
    assert client.get("/v1/sessions/deleted", headers=admin).json()["sessions"] == []
