"""A closed AimLiveTrace must swallow late writes.

AimPrimaryHub keeps one AimLiveClient, and its ``trace``, across WebSocket
sessions, but each session closes its trace file when it ends. A stale
client's late ``close()`` then logs into a closed trace; raising there
surfaced to users as "AiM connect failed: I/O operation on closed file".
"""

from __future__ import annotations

import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "backend"))

from services.aim_live_trace import AimLiveTrace  # noqa: E402


def test_trace_log_after_close_does_not_raise(tmp_path, monkeypatch):
    monkeypatch.setattr("services.aim_live_trace._SESSION_DIR", tmp_path)
    trace = AimLiveTrace(configured_host="10.0.0.1")
    trace.close(outcome="normal")

    # Simulates a stale AimLiveClient's close()/_emit_trace() firing on the
    # *next* connect attempt, after this session's trace file is closed.
    trace.log("client_close", snapshots=3, poll_a_timeouts=0)
    trace.close(outcome="already_closed")  # close() itself must be idempotent too


def test_trace_survives_write_after_underlying_file_closed_directly(tmp_path, monkeypatch):
    """Same failure mode, but the file handle is closed without going
    through `AimLiveTrace.close()` -- covers the `ValueError` catch path."""
    monkeypatch.setattr("services.aim_live_trace._SESSION_DIR", tmp_path)
    trace = AimLiveTrace(configured_host="10.0.0.1")
    trace._fh.close()  # bypass AimLiveTrace's own bookkeeping

    trace.log("client_close", snapshots=1, poll_a_timeouts=0)  # must not raise
