import dataclasses
import hashlib

import httpx
import pytest
from fastapi.testclient import TestClient

from quickscope_server.app import create_app


def sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def member_headers(client, github, login="pat", token="gh-1"):
    github.add_user(token, login)
    res = client.post("/v1/auth/github", json={"github_token": token})
    return {"Authorization": f"Bearer {res.json()['api_token']}"}


@pytest.fixture
def headers(client, github):
    return member_headers(client, github)


def put(client, headers, data: bytes, path_sha: str | None = None):
    return client.put(f"/v1/blobs/{path_sha or sha(data)}", content=data, headers=headers)


def test_upload_stores_blob(client, headers, blob_store):
    data = b"telemetry bytes"
    res = put(client, headers, data)
    assert res.status_code == 200 and res.json() == {"exists": False}
    assert blob_store.exists(sha(data))


def test_upload_existing_blob_skips_the_body(client, headers, blob_store, tmp_path):
    real = b"already here"
    f = tmp_path / "x"
    f.write_bytes(real)
    blob_store.put_file(sha(real), f)
    # The body would fail the hash check; the server must not even read it.
    res = put(client, headers, b"completely different bytes", path_sha=sha(real))
    assert res.status_code == 200 and res.json() == {"exists": True}


def test_hash_mismatch_is_422_and_nothing_is_stored(client, headers, blob_store):
    res = put(client, headers, b"some bytes", path_sha=sha(b"other bytes"))
    assert res.status_code == 422 and res.json()["detail"] == "hash_mismatch"
    assert not blob_store.exists(sha(b"other bytes")) and not blob_store.exists(sha(b"some bytes"))


def test_empty_body_is_refused(client, headers, blob_store):
    res = put(client, headers, b"")
    assert res.status_code == 422 and res.json()["detail"] == "empty"
    assert not blob_store.exists(sha(b""))


@pytest.fixture
def small_client(settings, engine, blob_store, github, tmp_path):
    small = dataclasses.replace(settings, max_blob_bytes=1024, upload_tmp_dir=str(tmp_path / "tmp"))
    (tmp_path / "tmp").mkdir()
    with TestClient(create_app(small, blob_store, github, engine)) as c:
        yield c


def test_over_the_cap_is_413(small_client, github, blob_store, tmp_path):
    headers = member_headers(small_client, github)
    data = b"x" * 2048
    res = put(small_client, headers, data)
    assert res.status_code == 413
    assert not blob_store.exists(sha(data))
    assert list((tmp_path / "tmp").iterdir()) == []


def test_exactly_at_the_cap_is_accepted(small_client, github, blob_store):
    headers = member_headers(small_client, github)
    data = b"y" * 1024
    assert put(small_client, headers, data).status_code == 200
    assert blob_store.exists(sha(data))


def test_chunked_body_without_content_length_is_hashed_and_capped(small_client, github, blob_store, tmp_path):
    headers = member_headers(small_client, github)

    def chunks(total):
        for _ in range(total // 256):
            yield b"z" * 256

    big = b"z" * 2048
    res = small_client.put(f"/v1/blobs/{sha(big)}", content=chunks(2048), headers=headers)
    assert res.status_code == 413 and list((tmp_path / "tmp").iterdir()) == []

    ok = b"z" * 768
    res = small_client.put(f"/v1/blobs/{sha(ok)}", content=chunks(768), headers=headers)
    assert res.status_code == 200 and blob_store.exists(sha(ok))


@pytest.mark.parametrize("bad", ["abc", "A" * 64, "g" * 64, "a" * 63, "a" * 65])
def test_bad_sha_in_the_path_is_422(client, headers, bad):
    assert client.put(f"/v1/blobs/{bad}", content=b"x", headers=headers).status_code == 422
    assert client.get(f"/v1/blobs/{bad}", headers=headers, follow_redirects=False).status_code == 422


def test_upload_and_download_need_a_token(client):
    assert client.put(f"/v1/blobs/{sha(b'x')}", content=b"x").status_code == 401
    assert client.get(f"/v1/blobs/{sha(b'x')}", follow_redirects=False).status_code == 401


def test_download_redirects_to_a_presigned_url_that_serves_the_bytes(client, headers):
    data = b"download me" * 100
    put(client, headers, data)
    res = client.get(f"/v1/blobs/{sha(data)}", headers=headers, follow_redirects=False)
    assert res.status_code == 302
    location = res.headers["location"]
    assert "X-Amz-Expires=300" in location
    assert httpx.get(location).content == data


def test_download_of_a_missing_blob_is_404(client, headers):
    assert client.get(f"/v1/blobs/{sha(b'nothing')}", headers=headers, follow_redirects=False).status_code == 404


def test_temp_files_are_removed_after_every_outcome(settings, engine, blob_store, github, tmp_path):
    cfg = dataclasses.replace(settings, upload_tmp_dir=str(tmp_path / "tmp"))
    (tmp_path / "tmp").mkdir()
    with TestClient(create_app(cfg, blob_store, github, engine)) as c:
        headers = member_headers(c, github)
        put(c, headers, b"good bytes")                              # stored
        put(c, headers, b"mismatch", path_sha=sha(b"something"))   # rejected
        put(c, headers, b"good bytes")                              # already exists
        put(c, headers, b"")                                        # empty
    assert list((tmp_path / "tmp").iterdir()) == []
