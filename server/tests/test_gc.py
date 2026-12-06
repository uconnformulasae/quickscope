import hashlib
from datetime import datetime, timedelta, timezone

import pytest
from sqlalchemy import text

from quickscope_server.gc import run_gc


def sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


@pytest.fixture
def uploader(client, github, engine):
    github.add_user("gh-pat", "pat")
    res = client.post("/v1/auth/github", json={"github_token": "gh-pat"})
    return {"Authorization": f"Bearer {res.json()['api_token']}"}


def make_session(client, headers, data: bytes):
    digest = sha(data)
    client.put(f"/v1/blobs/{digest}", content=data, headers=headers)
    client.put(f"/v1/sessions/{digest}", json={"filename": "run.xrk", "size_bytes": len(data)}, headers=headers)
    return digest


def delete_at(engine, digest, when: datetime):
    with engine.begin() as c:
        c.execute(text("update sessions set deleted_at = :w where sha256 = :s"), {"w": when, "s": digest})


def put_orphan(blob_store, tmp_path, data: bytes):
    f = tmp_path / "orphan"
    f.write_bytes(data)
    blob_store.put_file(sha(data), f)
    return sha(data)


NOW = datetime.now(timezone.utc)


def test_blob_of_an_old_deleted_session_is_removed(client, uploader, engine, blob_store):
    digest = make_session(client, uploader, b"old")
    delete_at(engine, digest, NOW - timedelta(days=31))
    assert run_gc(engine, blob_store, NOW) == {"deleted_session_blobs": 1, "orphan_blobs": 0}
    assert not blob_store.exists(digest)


def test_blob_of_a_recently_deleted_session_is_kept(client, uploader, engine, blob_store):
    digest = make_session(client, uploader, b"recent")
    delete_at(engine, digest, NOW - timedelta(days=29))
    assert run_gc(engine, blob_store, NOW)["deleted_session_blobs"] == 0
    assert blob_store.exists(digest)


def test_exactly_thirty_days_is_still_kept(client, uploader, engine, blob_store):
    digest = make_session(client, uploader, b"edge")
    delete_at(engine, digest, NOW - timedelta(days=30))
    assert run_gc(engine, blob_store, NOW)["deleted_session_blobs"] == 0
    assert blob_store.exists(digest)


def test_blob_of_a_live_session_is_never_removed(client, uploader, engine, blob_store):
    digest = make_session(client, uploader, b"live")
    far_future = NOW + timedelta(days=3650)
    assert run_gc(engine, blob_store, far_future) == {"deleted_session_blobs": 0, "orphan_blobs": 0}
    assert blob_store.exists(digest)


def test_orphan_older_than_a_day_is_removed_and_a_newer_one_kept(engine, blob_store, tmp_path):
    orphan = put_orphan(blob_store, tmp_path, b"orphan")
    assert run_gc(engine, blob_store, NOW)["orphan_blobs"] == 0          # just uploaded: an upload may be mid-way
    assert blob_store.exists(orphan)
    assert run_gc(engine, blob_store, NOW + timedelta(days=2)) == {"deleted_session_blobs": 0, "orphan_blobs": 1}
    assert not blob_store.exists(orphan)


def test_a_blob_with_a_session_row_is_not_an_orphan(client, uploader, engine, blob_store):
    digest = make_session(client, uploader, b"owned")
    assert run_gc(engine, blob_store, NOW + timedelta(days=2))["orphan_blobs"] == 0
    assert blob_store.exists(digest)


def test_restore_after_gc_is_410_and_the_tombstone_stays(client, uploader, engine, blob_store, github):
    github.add_user("gh-ada", "ada")
    client.post("/v1/auth/github", json={"github_token": "gh-ada"})
    with engine.begin() as c:
        c.execute(text("update users set role = 'admin' where github_login = 'ada'"))
    admin = {"Authorization": f"Bearer {client.post('/v1/auth/github', json={'github_token': 'gh-ada'}).json()['api_token']}"}
    digest = make_session(client, uploader, b"gone")
    client.delete(f"/v1/sessions/{digest}", headers=admin)
    delete_at(engine, digest, NOW - timedelta(days=40))
    run_gc(engine, blob_store, NOW)
    assert client.post(f"/v1/sessions/{digest}/restore", headers=admin).status_code == 410
    row = client.get("/v1/changes", headers=admin).json()["changes"][0]
    assert row["sha256"] == digest and row["deleted_at"] is not None


def test_gc_is_idempotent(client, uploader, engine, blob_store, tmp_path):
    digest = make_session(client, uploader, b"old")
    delete_at(engine, digest, NOW - timedelta(days=31))
    put_orphan(blob_store, tmp_path, b"orphan")
    later = NOW + timedelta(days=2)
    assert run_gc(engine, blob_store, later) == {"deleted_session_blobs": 1, "orphan_blobs": 1}
    assert run_gc(engine, blob_store, later) == {"deleted_session_blobs": 0, "orphan_blobs": 0}


def test_a_deleted_session_whose_blob_is_already_gone_is_not_counted(client, uploader, engine, blob_store):
    digest = make_session(client, uploader, b"old")
    delete_at(engine, digest, NOW - timedelta(days=31))
    blob_store.delete(digest)
    assert run_gc(engine, blob_store, NOW)["deleted_session_blobs"] == 0
