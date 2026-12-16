from datetime import datetime, timedelta, timezone
from urllib.parse import parse_qs, urlparse

import httpx

SHA = "ab" * 32
OTHER = "cd" * 32


def make_file(tmp_path, data=b"0123456789", name="f.bin"):
    p = tmp_path / name
    p.write_bytes(data)
    return p


def test_put_then_exists(blob_store, tmp_path):
    assert blob_store.exists(SHA) is False
    blob_store.put_file(SHA, make_file(tmp_path))
    assert blob_store.exists(SHA) is True
    assert blob_store.exists(OTHER) is False


def test_put_stores_under_blobs_prefix(blob_store, tmp_path, _bucket):
    blob_store.put_file(SHA, make_file(tmp_path))
    keys = [o["Key"] for o in _bucket.list_objects_v2(Bucket="quickscope-test")["Contents"]]
    assert keys == [f"blobs/{SHA}"]


def test_presigned_url_downloads_the_bytes_and_supports_range(blob_store, tmp_path):
    blob_store.put_file(SHA, make_file(tmp_path, b"0123456789"))
    url = blob_store.presigned_get_url(SHA)
    assert httpx.get(url).content == b"0123456789"
    ranged = httpx.get(url, headers={"Range": "bytes=2-5"})
    assert ranged.status_code == 206 and ranged.content == b"2345"


def test_presigned_url_is_valid_for_300_seconds_by_default(blob_store):
    query = parse_qs(urlparse(blob_store.presigned_get_url(SHA)).query)
    assert query["X-Amz-Expires"] == ["300"]
    assert parse_qs(urlparse(blob_store.presigned_get_url(SHA, expires_s=60)).query)["X-Amz-Expires"] == ["60"]


def test_delete_is_idempotent(blob_store, tmp_path):
    blob_store.put_file(SHA, make_file(tmp_path))
    blob_store.delete(SHA)
    blob_store.delete(SHA)
    blob_store.delete(OTHER)  # never existed
    assert blob_store.exists(SHA) is False


def test_list_blobs_returns_hashes_and_times(blob_store, tmp_path):
    blob_store.put_file(SHA, make_file(tmp_path, b"a", "a.bin"))
    blob_store.put_file(OTHER, make_file(tmp_path, b"b", "b.bin"))
    listed = dict(blob_store.list_blobs())
    assert set(listed) == {SHA, OTHER}
    assert all(isinstance(t, datetime) and t.tzinfo is not None for t in listed.values())
    assert abs(datetime.now(timezone.utc) - listed[SHA]) < timedelta(minutes=5)


def test_list_blobs_on_an_empty_store(blob_store):
    assert list(blob_store.list_blobs()) == []


def test_large_file_roundtrip(blob_store, tmp_path):
    data = bytes(range(256)) * 40_000  # about 10 MB, enough to use a multipart upload
    blob_store.put_file(SHA, make_file(tmp_path, data))
    assert httpx.get(blob_store.presigned_get_url(SHA)).content == data
