"""Files kept on the server's own disk, and the launcher that serves them."""

import hashlib
import os
from datetime import datetime, timedelta, timezone

import pytest
from fastapi.testclient import TestClient

from quickscope_server.config import ConfigError, load_settings

DATA = b"0123456789" * 100
SHA = hashlib.sha256(DATA).hexdigest()


def disk_env(tmp_path, **extra):
    return {"DATABASE_URL": "postgresql+psycopg://x/y", "FILES_DIR": str(tmp_path / "files"), **extra}


def test_a_files_dir_makes_the_s3_settings_unnecessary(tmp_path):
    assert load_settings(disk_env(tmp_path)).files_dir == str(tmp_path / "files")


def test_without_a_files_dir_s3_is_still_required():
    with pytest.raises(ConfigError, match="S3_BUCKET"):
        load_settings({"DATABASE_URL": "postgresql+psycopg://x/y"})


@pytest.fixture
def store(tmp_path):
    from quickscope_server.blobs import DiskBlobStore

    return DiskBlobStore(tmp_path / "files")


def put(store, tmp_path, data=DATA):
    src = tmp_path / "src"
    src.write_bytes(data)
    store.put_file(hashlib.sha256(data).hexdigest(), src)


def test_put_exists_list_and_delete(store, tmp_path):
    assert not store.exists(SHA)
    put(store, tmp_path)
    assert store.exists(SHA)
    [(sha, modified)] = list(store.list_blobs())
    assert sha == SHA
    assert abs(datetime.now(timezone.utc) - modified) < timedelta(minutes=1)
    store.delete(SHA)
    store.delete(SHA)                       # deleting twice is fine
    assert not store.exists(SHA) and list(store.list_blobs()) == []


def test_a_half_written_file_is_never_listed(store, tmp_path):
    (tmp_path / "files" / "blobs" / ".tmp-abc").write_bytes(b"half")
    assert list(store.list_blobs()) == []


@pytest.fixture
def served(tmp_path, engine, cas):
    from quickscope_server.app import create_app
    from quickscope_server.blobs import DiskBlobStore
    from quickscope_server.config import load_settings

    from conftest import TEST_DB_URL

    settings = load_settings({"DATABASE_URL": TEST_DB_URL, "FILES_DIR": str(tmp_path / "files")})
    client = TestClient(create_app(settings, DiskBlobStore(settings.files_dir), cas, engine),
                        base_url="https://box.example.ts.net")
    token = cas.sign_in(client, "pat").json()["api_token"]
    auth = {"Authorization": f"Bearer {token}"}
    assert client.put(f"/v1/blobs/{SHA}", content=DATA, headers=auth).status_code == 200
    return client, auth


def link(served):
    client, auth = served
    res = client.get(f"/v1/blobs/{SHA}", headers=auth, follow_redirects=False)
    assert res.status_code == 302
    return res.headers["location"]


def test_the_download_link_is_absolute_and_needs_no_token(served):
    url = link(served)
    assert url.startswith(f"https://box.example.ts.net/v1/files/{SHA}?")
    res = served[0].get(url)
    assert res.status_code == 200 and res.content == DATA


def test_a_download_can_resume(served):
    res = served[0].get(link(served), headers={"Range": "bytes=990-"})
    assert res.status_code == 206 and res.content == DATA[990:]


@pytest.mark.parametrize("tamper", [
    lambda u: u[:-1] + ("0" if u[-1] != "0" else "1"),            # signature
    lambda u: u.replace("expires=", "expires=9"),                 # a later expiry
    lambda u: u.replace(SHA, "f" * 64),                           # another file
    lambda u: u.split("?")[0],                                    # no signature at all
    lambda u: u.split("sig=")[0] + "sig=%C3%A9",                  # not ASCII
])
def test_a_changed_link_is_refused(served, tamper):
    assert served[0].get(tamper(link(served))).status_code == 403


def test_an_expired_link_is_refused(served, monkeypatch):
    url = link(served)
    from quickscope_server import blobs

    later = blobs.time.time() + 301
    monkeypatch.setattr(blobs.time, "time", lambda: later)
    assert served[0].get(url).status_code == 403


def test_links_still_work_after_a_restart(tmp_path):
    from quickscope_server.blobs import DiskBlobStore

    url = DiskBlobStore(tmp_path / "files").presigned_get_url(SHA)
    query = dict(p.split("=") for p in url.split("?")[1].split("&"))
    again = DiskBlobStore(tmp_path / "files")
    assert again.link_is_good(SHA, query["expires"], query["sig"])
    assert os.stat(tmp_path / "files" / ".signing-key").st_mode & 0o077 == 0


def test_an_s3_server_has_no_files_route(client):
    assert client.get(f"/v1/files/{SHA}?expires=9999999999&sig=x").status_code == 404


def test_the_launcher_builds_a_working_app_from_the_environment(tmp_path, engine, monkeypatch):
    from conftest import TEST_DB_URL
    from quickscope_server import main

    monkeypatch.setenv("DATABASE_URL", TEST_DB_URL)
    monkeypatch.setenv("FILES_DIR", str(tmp_path / "files"))
    client = TestClient(main.create())
    assert client.get("/v1/meta").json()["cas_server_url"] == "https://login.uconn.edu/cas"
    assert (tmp_path / "files" / "blobs").is_dir()
