"""Run the XRK parse in a child process.

libxrk's parser is a compiled extension fed straight from the file: a crafted
file can fault it or keep it busy for minutes, and in-process either one takes
the whole backend with it. The child absorbs both — a fault, a timeout or an
exception all reach the caller as :class:`ParseError`, and the next parse gets
a fresh child.

One child serves every parse, so the interpreter and pyarrow are imported once
instead of per file. ``PARSE_GATE`` already serializes parses; ``_lock`` keeps
that true even if some future caller skips the gate.
"""

from __future__ import annotations

import atexit
import multiprocessing as mp
import os
import signal
import sys
import threading
from concurrent.futures import ThreadPoolExecutor
from importlib import import_module
from multiprocessing.connection import Connection, wait
from pathlib import Path
from typing import Any


class ParseError(Exception):
    """A file could not be parsed: the child faulted, timed out or raised."""


# The 33 MB endurance fixture parses in about a second. A crafted file can hold
# libxrk's resync loop for minutes, so this is generous but finite.
PARSE_TIMEOUT_S = 120.0

# Address space ceiling for the child. The same fixture peaks around 250 MB, so
# this is roughly eight times the largest real session. Linux only: pyarrow's
# allocator reserves address space eagerly and we cannot test what that costs on
# macOS, where a limit that is too low would reject legitimate files.
MEMORY_LIMIT_BYTES = 2 * 1024**3

# Import path of the parse the child runs, as ``module:function``. Tests point
# it at a stand-in to prove the isolation holds.
PARSE_TARGET = "parsers:libxrk_parse_to_bundle"

_lock = threading.Lock()
_proc: mp.process.BaseProcess | None = None
_conn: Connection | None = None

# Linux delivers the parent-death signal when the *thread* that started the
# child exits, and server worker threads exit when idle. Starting every child
# from this one thread, which lives as long as the backend, ties the child to
# the process instead.
_spawner = ThreadPoolExecutor(max_workers=1, thread_name_prefix="quickscope-parse-spawner")


def _limit_child_resources() -> None:
    try:
        import resource
    except ImportError:
        return  # Windows: the wall-clock timeout is the only guard
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))  # a fault per bad file would fill the disk
    if not sys.platform.startswith("linux"):
        return
    _, hard = resource.getrlimit(resource.RLIMIT_AS)
    if hard == resource.RLIM_INFINITY or hard > MEMORY_LIMIT_BYTES:
        resource.setrlimit(resource.RLIMIT_AS, (MEMORY_LIMIT_BYTES, hard))


def _die_with_parent() -> None:
    """Ask the kernel to kill this child when the backend goes away (Linux).

    Closing the pipe is enough while the child is idle, but a parse holding the
    GIL cannot notice that, so a hard-killed backend would otherwise leave the
    child running to the end of the file. Windows gets the same from Electron's
    ``taskkill /t``; macOS has no equivalent.
    """
    if not sys.platform.startswith("linux"):
        return
    try:
        import ctypes

        pr_set_pdeathsig = 1
        ctypes.CDLL("libc.so.6", use_errno=True).prctl(pr_set_pdeathsig, signal.SIGKILL)
    except OSError:
        pass


def _no_crash_dialog() -> None:
    """Let a faulting child exit at once on Windows (no error-reporting dialog).

    Otherwise Windows keeps the dead process open behind a dialog, and the
    parse waits out its full timeout instead of failing straight away.
    """
    if sys.platform == "win32":
        import ctypes

        sem_failcriticalerrors, sem_nogpfaulterrorbox = 0x0001, 0x0002
        ctypes.windll.kernel32.SetErrorMode(sem_failcriticalerrors | sem_nogpfaulterrorbox)


def _child_main(conn: Connection) -> None:
    """Parse whatever the parent sends until it closes the pipe."""
    _no_crash_dialog()
    _die_with_parent()
    if os.getppid() == 1:
        return  # the backend died in the moment before the line above
    _limit_child_resources()
    while True:
        try:
            target, path, dest = conn.recv()
        except EOFError:
            return
        module_name, _, func_name = target.partition(":")
        args = (Path(path),) if dest is None else (Path(path), Path(dest))
        try:
            result: tuple[str, Any] = ("ok", getattr(import_module(module_name), func_name)(*args))
        except Exception as exc:
            result = ("error", f"{type(exc).__name__}: {exc}")
        conn.send(result)


def _stop_child() -> None:
    """Kill the current child, if any. Caller holds ``_lock``."""
    global _proc, _conn
    proc, conn, _proc, _conn = _proc, _conn, None, None
    if conn is not None:
        conn.close()
    if proc is not None:
        if proc.is_alive():
            proc.kill()
        proc.join(5)


def _start_child() -> tuple[mp.process.BaseProcess, Connection]:
    """Spawn the parse child. Caller holds ``_lock``."""
    return _spawner.submit(_spawn_child).result()


def _spawn_child() -> tuple[mp.process.BaseProcess, Connection]:
    global _proc, _conn
    # Spawn on every OS: fork would inherit the server's threads and sockets,
    # and a PyInstaller build has no fork at all on Windows.
    ctx = mp.get_context("spawn")
    parent_conn, child_conn = ctx.Pipe()
    # daemon: multiprocessing kills it if the backend exits without shutdown().
    _proc = ctx.Process(
        target=_child_main, args=(child_conn,), name="quickscope-parse", daemon=True
    )
    _proc.start()
    child_conn.close()
    _conn = parent_conn
    return _proc, parent_conn


def run(path: Path, *, dest: Path | None = None, timeout_s: float = PARSE_TIMEOUT_S) -> Any:
    """Parse ``path`` in the child. Raises :class:`ParseError` if it cannot.

    ``dest`` is passed on to the target as a second argument: a file it may
    leave its result in, for a result too big to want back down the pipe. The
    caller names it, so the caller knows what to read and what to clean up.
    """
    with _lock:
        proc, conn = (_proc, _conn) if _proc is not None and _proc.is_alive() else _start_child()
        try:
            conn.send((PARSE_TARGET, str(path), None if dest is None else str(dest)))
            ready = wait([conn, proc.sentinel], timeout=timeout_s)
            reply = conn.recv() if ready else None
        except Exception as exc:  # a dead child: broken pipe, EOF, truncated reply
            _stop_child()
            raise ParseError(f"the parser process stopped while reading {path.name}") from exc
        if reply is None:
            _stop_child()
            raise ParseError(f"parsing {path.name} timed out after {timeout_s:.0f}s")
        kind, payload = reply
        if kind == "error":
            raise ParseError(payload)
        return payload


def prewarm() -> None:
    """Start the child now, so the first parse does not wait for it.

    Spawning re-runs the executable and loads pyarrow and libxrk again, which
    a packaged build otherwise pays for when the user opens their first file:
    1.06 s to upload one against 0.55 s when the child is already there. It
    costs about 0.1 s of startup and 118 MB resident whether or not anything
    is parsed. Returns once the child is started, not once it can parse.
    """
    with _lock:
        if _proc is None or not _proc.is_alive():
            _start_child()


def shutdown() -> None:
    """Stop the parse child. Safe to call when none is running."""
    with _lock:
        _stop_child()


atexit.register(shutdown)
