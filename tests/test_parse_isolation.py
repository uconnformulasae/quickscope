"""The parse runs in a child process, so a bad file cannot take the backend down."""

from __future__ import annotations

import os
import subprocess
import sys
import time
from pathlib import Path

import pytest

from conftest import REPO_ROOT, fixture_xrk
from parsers import isolated, libxrk_parse, parse_xrk
from parsers.isolated import ParseError
from services.xrk_export import MAX_INFLATED_BYTES
from test_xrk_export import zeros_xrz


@pytest.fixture(autouse=True)
def fresh_child():
    isolated.shutdown()
    yield
    isolated.shutdown()


def _target(monkeypatch: pytest.MonkeyPatch, name: str) -> None:
    monkeypatch.setattr(isolated, "PARSE_TARGET", f"parse_stand_ins:{name}")


def test_a_parser_that_dies_raises_parse_error(monkeypatch: pytest.MonkeyPatch):
    _target(monkeypatch, "crash")

    with pytest.raises(ParseError):
        isolated.run(Path("whatever.xrk"))


def test_the_backend_keeps_parsing_after_one_died(monkeypatch: pytest.MonkeyPatch):
    _target(monkeypatch, "crash")
    with pytest.raises(ParseError):
        isolated.run(Path("whatever.xrk"))

    _target(monkeypatch, "echo_name")
    assert isolated.run(Path("next.xrk")) == "next.xrk"


def test_a_parser_that_never_finishes_times_out(monkeypatch: pytest.MonkeyPatch):
    _target(monkeypatch, "hang")

    started = time.monotonic()
    with pytest.raises(ParseError, match="timed out"):
        isolated.run(Path("slow.xrk"), timeout_s=1.0)

    assert time.monotonic() - started < 30
    _target(monkeypatch, "echo_name")
    assert isolated.run(Path("next.xrk")) == "next.xrk"


def test_an_exception_in_the_child_raises_parse_error(monkeypatch: pytest.MonkeyPatch):
    _target(monkeypatch, "missing_function")

    with pytest.raises(ParseError):
        isolated.run(Path("whatever.xrk"))


def test_an_upload_that_kills_the_parser_is_rejected_and_the_api_stays_up(
    api_client, isolated_data_dir: Path, monkeypatch: pytest.MonkeyPatch
):
    _target(monkeypatch, "crash")

    res = api_client.post(
        "/api/upload", files={"file": ("bad.xrk", b"data", "application/octet-stream")}
    )

    assert res.status_code == 422
    # The child really died, rather than the target declining the file: an
    # error reply would give the same 422 while proving nothing.
    assert isolated._proc is None
    assert api_client.get("/api/sessions").json() == []
    assert not list((isolated_data_dir / "sessions").iterdir())
    assert api_client.get("/api/health").json() == {"app": "quickscope"}


def test_an_xrz_that_inflates_past_the_cap_never_reaches_the_parser(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    monkeypatch.setenv("QUICKSCOPE_PARSER", "libxrk")
    xrz = tmp_path / "zeros.xrz"
    xrz.write_bytes(zeros_xrz(MAX_INFLATED_BYTES + 1024 * 1024))

    started = time.monotonic()
    with pytest.raises(ParseError, match="inflates past"):
        parse_xrk(xrz)

    # Rejected on the stream, not left to the wall-clock timeout.
    assert time.monotonic() - started < isolated.PARSE_TIMEOUT_S / 2


def _ipc_bytes(table) -> bytes:
    """Serialized schema, field metadata and buffers.

    ``Table.equals`` is no use here: telemetry channels carry NaN for sensor
    dropouts, and NaN never equals itself, so two parses of one file compare
    unequal even when every byte matches.
    """
    import pyarrow as pa

    sink = pa.BufferOutputStream()
    with pa.ipc.new_stream(sink, table.schema) as writer:
        writer.write_table(table)
    return sink.getvalue().to_pybytes()


@pytest.mark.libxrk
def test_a_real_session_parses_byte_identically_to_in_process(monkeypatch: pytest.MonkeyPatch):
    xrk = fixture_xrk()
    if xrk is None:
        pytest.skip("No .xrk/.xrz in tests/fixtures")
    monkeypatch.setenv("QUICKSCOPE_PARSER", "libxrk")

    in_process = libxrk_parse(xrk)
    isolated_log = parse_xrk(xrk)

    assert list(isolated_log.channels) == list(in_process.channels)
    for name, table in in_process.channels.items():
        assert _ipc_bytes(isolated_log.channels[name]) == _ipc_bytes(table), name
    assert _ipc_bytes(isolated_log.laps) == _ipc_bytes(in_process.laps)
    assert isolated_log.metadata == in_process.metadata
    assert isolated_log.file_name == in_process.file_name


def test_the_child_does_not_run_the_server(monkeypatch: pytest.MonkeyPatch):
    """A spawned child re-imports; a frozen build re-runs the executable."""
    _target(monkeypatch, "server_modules")

    assert isolated.run(Path("a.xrk")) == []


_HOLDER = """
import threading, time
from pathlib import Path
from parsers import isolated

if __name__ == "__main__":
    isolated.PARSE_TARGET = "parse_stand_ins:hang"
    threading.Thread(target=lambda: isolated.run(Path("x.xrk"), timeout_s=600), daemon=True).start()
    while isolated._proc is None or not isolated._proc.is_alive():
        time.sleep(0.05)
    print(isolated._proc.pid, flush=True)
    time.sleep(120)
"""


@pytest.mark.skipif(not sys.platform.startswith("linux"), reason="PR_SET_PDEATHSIG is Linux-only")
def test_a_hard_killed_backend_leaves_no_parse_child(tmp_path: Path):
    """A parse in progress cannot see the pipe close, so the kernel has to do it."""
    script = tmp_path / "holder.py"
    script.write_text(_HOLDER)
    env = {
        **os.environ,
        "PYTHONPATH": os.pathsep.join([str(REPO_ROOT / "backend"), str(REPO_ROOT / "tests")]),
    }
    holder = subprocess.Popen(
        [sys.executable, str(script)], env=env, stdout=subprocess.PIPE, text=True,
    )
    try:
        child_pid = int(holder.stdout.readline())
        assert Path(f"/proc/{child_pid}").exists()

        holder.kill()
        holder.wait(10)

        for _ in range(100):
            if not Path(f"/proc/{child_pid}").exists():
                break
            time.sleep(0.1)
        assert not Path(f"/proc/{child_pid}").exists(), "the parse child outlived the backend"
    finally:
        holder.kill()


def test_prewarm_starts_the_child_the_next_parse_uses(monkeypatch: pytest.MonkeyPatch):
    _target(monkeypatch, "echo_name")

    isolated.prewarm()

    warmed = isolated._proc
    assert warmed is not None and warmed.is_alive()
    assert isolated.run(Path("a.xrk")) == "a.xrk"
    assert isolated._proc is warmed, "the warmed child did the parse"


def test_shutdown_leaves_no_child_behind(monkeypatch: pytest.MonkeyPatch):
    _target(monkeypatch, "echo_name")
    isolated.run(Path("a.xrk"))
    child = isolated._proc
    assert child is not None and child.is_alive()

    isolated.shutdown()

    assert not child.is_alive()
    assert isolated._proc is None


def test_the_child_outlives_the_request_thread_that_started_it(monkeypatch: pytest.MonkeyPatch):
    # Server worker threads come and go; the next request's parse must still
    # find the child alive, not killed along with an idle thread.
    import threading

    _target(monkeypatch, "echo_name")
    starter = threading.Thread(target=isolated.run, args=(Path("a.xrk"),))
    starter.start()
    starter.join()
    child = isolated._proc
    assert child is not None

    time.sleep(0.5)

    assert child.is_alive()
    assert isolated.run(Path("b.xrk")) == "b.xrk"
    assert isolated._proc is child


def test_a_backend_running_as_pid_1_still_gets_a_working_child(monkeypatch: pytest.MonkeyPatch):
    # In a container the backend is often PID 1, so the child's parent is 1
    # from the start, not only once the backend has died.
    import multiprocessing
    import threading

    for name in ("_no_crash_dialog", "_die_with_parent", "_limit_child_resources"):
        monkeypatch.setattr(isolated, name, lambda: None)  # process-wide; not for the test runner
    monkeypatch.setattr(isolated.os, "getppid", lambda: 1)
    ours, theirs = multiprocessing.Pipe()
    child = threading.Thread(target=isolated._child_main, args=(theirs, 1), daemon=True)
    child.start()

    ours.send(("parse_stand_ins:echo_name", "/data/run.xrk", None))
    assert ours.poll(5), "the child gave up instead of parsing"
    assert ours.recv() == ("ok", "run.xrk")
    ours.close()
    child.join(5)
    assert not child.is_alive()
