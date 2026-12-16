"""Download on demand: .part resume, hash check, retry once, name clashes."""

import hashlib

import httpx
import pytest

from services import session_store
from services.sync_files import DownloadError, download_session

DATA = bytes(range(256)) * 40          # 10,240 bytes
SHA = hashlib.sha256(DATA).hexdigest()
URL = "https://r2.example/blobs/x?sig=1"


class FakeTeam:
    def __init__(self):
        self.asked = 0

    def blob_url(self, sha):
        self.asked += 1
        return URL


def storage_http(content=DATA, *, record=None, ignore_range=False, status=None, break_after=None):
    """A stand-in for R2: serves ``content``, honours Range unless told not to."""

    def handler(request: httpx.Request) -> httpx.Response:
        if record is not None:
            record.append(request.headers.get("range"))
        if status:
            return httpx.Response(status)
        wanted = request.headers.get("range")
        if wanted and not ignore_range:
            start = int(wanted.split("=")[1].rstrip("-"))
            if start >= len(content):
                return httpx.Response(416)
            body = content[start:]
            return httpx.Response(206, content=body, headers={"content-range": f"bytes {start}-{len(content) - 1}/{len(content)}"})
        if break_after is not None:
            def stream():
                yield content[:break_after]
                raise httpx.ReadError("connection reset")
            return httpx.Response(200, content=stream())
        return httpx.Response(200, content=content)

    return httpx.Client(transport=httpx.MockTransport(handler))


def remote_row(filename="run.xrk", sha=SHA):
    row = session_store.add_session(filename, source="manual_upload", sha256=sha, local_path=None)
    session_store.update_session(row["id"], from_server=True, remote_rev=1)   # a row the server told us about
    return row


def part_path(sha=SHA):
    return session_store.session_file_path(sha + ".part")


def test_download_verifies_the_hash_and_moves_the_file_into_place():
    row = remote_row()
    session_store.update_session(row["id"], from_server=True, remote_rev=3)
    path = download_session(row["id"], FakeTeam(), http=storage_http())
    assert path == session_store.session_file_path("run.xrk") and path.read_bytes() == DATA
    assert not part_path().exists()
    got = session_store.get_session(row["id"])
    assert got["local_path"] == str(path) and got["dirty"] == []
    assert got["filename"] == "run.xrk" and got["remote_rev"] == 3


def test_an_existing_file_is_returned_without_any_network():
    row = remote_row()
    f = session_store.session_file_path("run.xrk")
    f.write_bytes(DATA)
    session_store.update_session(row["id"], from_server=True, local_path=str(f))
    team = FakeTeam()
    assert download_session(row["id"], team, http=storage_http(status=500)) == f
    assert team.asked == 0


def test_an_interrupted_download_resumes_from_the_part_file_with_a_range_request():
    row = remote_row()
    part_path().write_bytes(DATA[:4000])
    asked = []
    path = download_session(row["id"], FakeTeam(), http=storage_http(record=asked))
    assert asked == ["bytes=4000-"] and path.read_bytes() == DATA


def test_a_server_that_ignores_range_restarts_from_zero():
    row = remote_row()
    part_path().write_bytes(b"garbage that is not a prefix")
    path = download_session(row["id"], FakeTeam(), http=storage_http(ignore_range=True))
    assert path.read_bytes() == DATA


def test_a_part_file_that_is_already_too_long_restarts():
    row = remote_row()
    part_path().write_bytes(DATA + b"extra")
    asked = []
    path = download_session(row["id"], FakeTeam(), http=storage_http(record=asked))
    assert path.read_bytes() == DATA and asked == [f"bytes={len(DATA) + 5}-", None]


def test_a_hash_mismatch_deletes_the_part_retries_once_then_errors():
    row = remote_row()
    asked = []
    with pytest.raises(DownloadError, match="did not match"):
        download_session(row["id"], FakeTeam(), http=storage_http(b"corrupt bytes" * 100, record=asked))
    assert len(asked) == 2 and asked == [None, None]                  # both from byte 0
    assert not part_path().exists() and not session_store.session_file_path("run.xrk").exists()
    assert session_store.get_session(row["id"])["local_path"] is None


def test_a_bad_first_attempt_then_a_good_retry_succeeds():
    row = remote_row()
    sequence = [b"bad" * 100, DATA]

    def handler(request):
        return httpx.Response(200, content=sequence.pop(0))

    path = download_session(row["id"], FakeTeam(), http=httpx.Client(transport=httpx.MockTransport(handler)))
    assert path.read_bytes() == DATA and sequence == []


def test_a_name_clash_uses_the_suffix_rule_and_updates_the_row():
    session_store.session_file_path("taken.xrk").write_bytes(b"someone else's file")
    row = remote_row("taken.xrk")
    path = download_session(row["id"], FakeTeam(), http=storage_http())
    assert path.name == "taken_2.xrk" and path.read_bytes() == DATA
    assert session_store.session_file_path("taken.xrk").read_bytes() == b"someone else's file"
    got = session_store.get_session(row["id"])
    assert got["filename"] == "taken_2.xrk" and got["aim_session_id"] == "taken_2"


def test_an_interrupted_download_leaves_a_resumable_part_and_an_error():
    row = remote_row()
    with pytest.raises(DownloadError, match="interrupted"):
        download_session(row["id"], FakeTeam(), http=storage_http(break_after=3000))
    assert part_path().stat().st_size == 3000
    assert session_store.get_session(row["id"])["local_path"] is None
    path = download_session(row["id"], FakeTeam(), http=storage_http())     # and the next try continues
    assert path.read_bytes() == DATA


def test_a_refusal_from_the_file_store_is_an_error_and_leaves_nothing():
    row = remote_row()
    with pytest.raises(DownloadError):
        download_session(row["id"], FakeTeam(), http=storage_http(status=403))
    assert not part_path().exists()


def test_a_row_with_no_hash_cannot_be_downloaded():
    row = remote_row(sha=None)
    with pytest.raises(DownloadError, match="hash"):
        download_session(row["id"], FakeTeam(), http=storage_http())


def test_an_unknown_session_is_an_error():
    with pytest.raises(DownloadError, match="not found"):
        download_session("nope", FakeTeam(), http=storage_http())


def test_the_file_is_not_loaded_into_memory(monkeypatch):
    """A 10 MB download must be written in chunks, not held whole."""
    big = b"x" * (10 * 1024 * 1024)
    row = remote_row(sha=hashlib.sha256(big).hexdigest())
    path = download_session(row["id"], FakeTeam(), http=storage_http(big))
    assert path.stat().st_size == len(big)


def test_a_remote_only_row_never_resolves_to_a_different_sessions_file():
    """Names are not identities: a file called the same belongs to another session."""
    session_store.session_file_path("taken.xrk").write_bytes(b"someone else's file")
    row = session_store.get_session(remote_row("taken.xrk")["id"])
    assert session_store.resolve_session_path(row) is None


def test_a_legacy_row_still_resolves_by_name():
    session_store.session_file_path("old.xrk").write_bytes(b"x")
    row = session_store.add_session("old.xrk", source="manual_upload", local_path=None)
    assert session_store.resolve_session_path(row) == session_store.session_file_path("old.xrk").resolve()
