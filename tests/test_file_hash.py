import hashlib

import pytest

from services.file_hash import StreamHasher, sha256_file

EMPTY = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"


def test_sha256_file_matches_hashlib_across_chunks(tmp_path):
    data = bytes(range(256)) * 50
    path = tmp_path / "a.xrk"
    path.write_bytes(data)
    assert sha256_file(path, chunk_size=7) == hashlib.sha256(data).hexdigest()


def test_empty_file_hash(tmp_path):
    path = tmp_path / "empty.xrk"
    path.write_bytes(b"")
    assert sha256_file(path) == EMPTY


def test_hash_is_lowercase_hex_of_64_chars(tmp_path):
    path = tmp_path / "a.xrk"
    path.write_bytes(b"x")
    digest = sha256_file(path)
    assert len(digest) == 64 and digest == digest.lower() and int(digest, 16) >= 0


def test_stream_hasher_matches_one_shot():
    h = StreamHasher()
    for chunk in (b"hello ", b"", b"world"):
        h.update(chunk)
    assert h.hexdigest() == hashlib.sha256(b"hello world").hexdigest()


def test_missing_file_raises_filenotfound(tmp_path):
    with pytest.raises(FileNotFoundError):
        sha256_file(tmp_path / "nope.xrk")
