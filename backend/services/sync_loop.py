"""The sync loop: pull the team's changes, then push this laptop's own work.

One pass, in order: check the server (and that this build is new enough), pull changes by
server revision, push uploads the user asked for, push metadata edits, push team deletes.
Each step reads the index afresh and applies only the difference, so a crash anywhere
leaves rows that the next pass finishes. Uploads are **manual**: only rows the user marked
(``upload_requested``) leave the laptop.
"""

from __future__ import annotations

import logging
import threading
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Callable, Optional, Protocol

from services import session_store, sync_state
from services.session_cache import session_cache
from services.sync_client import (
    SyncConflict, SyncForbidden, SyncRejected, SyncUnauthorized, SyncUnreachable,
)
from version import CLIENT_VERSION, is_older

logger = logging.getLogger(__name__)

PULL_PAGE = 500


class _Client(Protocol):
    def meta(self) -> dict: ...
    def changes(self, since: int, limit: int = ...) -> dict: ...
    def put_blob(self, sha: str, path: Path) -> bool: ...
    def put_session(self, sha: str, row: dict) -> dict: ...
    def patch_session(self, sha: str, fields: dict) -> dict: ...
    def delete_session(self, sha: str) -> dict: ...


@dataclass
class PassResult:
    pulled: int = 0
    uploaded: int = 0
    patched: int = 0
    deleted: int = 0
    # None, "unreachable", "unauthorized", "incompatible" or "error"
    stopped: Optional[str] = None


def _wire(entry: dict, fields) -> dict:
    return {f: entry.get(f) for f in fields}


def run_pass(client: _Client) -> PassResult:
    result = PassResult()
    try:
        meta = client.meta()
        if is_older(CLIENT_VERSION, meta.get("min_client_version") or "0.0.0"):
            result.stopped = "incompatible"
            return result
        _pull(client, result)
        _push_uploads(client, result)
        _push_edits(client, result)
        _push_deletes(client, result)
    except SyncUnreachable:
        result.stopped = "unreachable"
        return result
    except SyncUnauthorized:
        result.stopped = "unauthorized"
        return result
    except SyncRejected as exc:
        logger.warning("Sync stopped: the server answered %s %s", exc.status, exc.detail)
        result.stopped = "unreachable" if exc.status >= 500 else "error"
        return result
    except (SyncForbidden, SyncConflict) as exc:  # not expected outside the per-row handlers
        logger.warning("Sync stopped on an unexpected answer: %s", exc)
        result.stopped = "error"
        return result
    state = sync_state.load()
    state["last_sync"] = datetime.now(timezone.utc).isoformat()
    sync_state.save(state)
    return result


# ─── Pull ────────────────────────────────────────────────────────────────────


def _pull(client: _Client, result: PassResult) -> None:
    state = sync_state.load()
    cursor = state["cursor"]
    while True:
        page = client.changes(cursor, PULL_PAGE)
        counts = session_store.apply_remote_changes(page["changes"])
        for session_id in counts["renamed"]:
            session_cache.evict(session_id)
        result.pulled += len(page["changes"])
        cursor = page["next_since"]
        state = sync_state.load()           # another writer (a notice) may have saved meanwhile
        state["cursor"] = cursor
        sync_state.save(state)              # only after the page is applied
        if not page["more"]:
            return


# ─── Uploads (manual) ────────────────────────────────────────────────────────


def _push_uploads(client: _Client, result: PassResult) -> None:
    for row in session_store.list_sessions():
        if not (row["upload_requested"] and row["remote_rev"] is None and row.get("sha256")):
            continue
        if row.get("pending_delete") or row.get("index_status") == "pending":
            continue
        path = session_store.resolve_session_path(row)
        if path is None:
            continue
        name = row["filename"]
        missing = session_store.missing_details(row)
        if missing:                          # queued by an older version, before details were required
            _give_up_upload(row, f"{name} was not uploaded: add its {', '.join(missing).lower()} first, then upload it again.")
            continue
        try:
            client.put_blob(row["sha256"], path)
            body = {"size_bytes": path.stat().st_size, **_wire(row, session_store.SYNCED_FIELDS)}
            server_row = client.put_session(row["sha256"], body)
        except SyncRejected as exc:
            if exc.status == 413:
                _give_up_upload(row, f"{name} is too large for the team server, so it was not uploaded.")
                continue
            if exc.status == 422 and exc.detail in ("hash_mismatch", "empty"):
                _give_up_upload(row, f"{name} changed after it was read, so it was not uploaded. Try again.")
                continue
            if exc.status == 422:
                _give_up_upload(row, f"The team server refused the details of {name} ({exc.detail}), so it was not uploaded.")
                continue
            if exc.status >= 500:
                raise
            _retry_later(f"{name} could not be uploaded", exc)
            continue
        except (SyncConflict, OSError) as exc:
            _retry_later(f"{name} could not be uploaded", exc)
            continue
        if server_row.get("deleted_at"):
            _give_up_upload(row, f"{name} was deleted for the team. Ask an admin to restore it.")
            continue
        session_store.adopt_server_row(row["id"], server_row)
        result.uploaded += 1


def _retry_later(problem: str, exc: Exception) -> None:
    """Say so (once) and move on: the row keeps its request and the next pass tries again."""
    logger.warning("Sync: %s: %s", problem, exc)
    sync_state.add_notice(f"{problem}. QuickScope will keep trying.")


def _give_up_upload(row: dict, notice: str) -> None:
    session_store.update_session(row["id"], upload_requested=False)
    sync_state.add_notice(notice)


# ─── Edits ───────────────────────────────────────────────────────────────────


def _push_edits(client: _Client, result: PassResult) -> None:
    for row in session_store.list_sessions():
        if row["remote_rev"] is None or not row["dirty"] or row.get("pending_delete") or not row.get("sha256"):
            continue
        sent = _wire(row, [f for f in row["dirty"] if f in session_store.SYNCED_FIELDS])
        if not sent:
            continue
        try:
            server_row = client.patch_session(row["sha256"], sent)
        except SyncConflict:
            continue                         # deleted for the team meanwhile: the next pull removes the row
        except SyncForbidden:
            # Not this person's upload: the server keeps its values. Stop retrying, and pull
            # everything again next pass so this row gets the server's values back.
            session_store.update_session(row["id"], from_server=True, dirty=[])
            state = sync_state.load()
            state["cursor"] = 0
            sync_state.save(state)
            sync_state.add_notice(f"Only the uploader or an admin can change {row['filename']}, so your edits were not sent.")
            continue
        except SyncRejected as exc:
            if exc.status == 404:
                session_store.update_session(row["id"], remote_rev=None, dirty=[], upload_requested=False)
                sync_state.add_notice(f"{row['filename']} is not on the team server any more, so its edits were not sent.")
                continue
            if exc.status >= 500:
                raise
            _retry_later(f"The team server refused the edits to {row['filename']}", exc)
            continue
        session_store.finish_patch(row["id"], sent, server_row["rev"])
        result.patched += 1


# ─── Deletes ─────────────────────────────────────────────────────────────────


def _push_deletes(client: _Client, result: PassResult) -> None:
    for row in session_store.list_sessions():
        if not row.get("pending_delete"):
            continue
        digest = row.get("sha256")
        try:
            if digest:
                client.delete_session(digest)
        except SyncForbidden:
            session_store.update_session(row["id"], pending_delete=False)
            sync_state.add_notice(f"You don't have permission to delete {row['filename']} for the team.")
            continue
        except SyncRejected as exc:
            if exc.status >= 500:
                raise
            if exc.status != 404:            # 404: the server never had it, so there is nothing to delete there
                _retry_later(f"{row['filename']} could not be deleted for the team", exc)
                continue
        # The local file is left alone: deleting for the team never deletes a copy on a laptop.
        session_store.release_from_team(row["id"])
        result.deleted += 1


# ─── The background runner ───────────────────────────────────────────────────


def _live_view_active() -> bool:
    try:
        from services.aim_primary_hub import get_aim_primary_hub

        return bool(getattr(get_aim_primary_hub(), "_live_active", False))
    except Exception:
        return False


def default_is_blocked() -> bool:
    """Sync stays out of the way of a logger pull and of live view (the car's hotspot has no internet)."""
    from services import aim_pull_progress

    return bool(aim_pull_progress.snapshot().get("active")) or _live_view_active()


class SyncRunner:
    """Runs passes in the background: at launch, every ``interval`` seconds, and when asked."""

    def __init__(
        self,
        client_factory: Callable[[], Optional[_Client]],
        *,
        interval: float = 10.0,
        max_backoff: float = 300.0,
        is_blocked: Optional[Callable[[], bool]] = None,
        backfill_done: Optional[Callable[[], bool]] = None,
        configured: Optional[Callable[[], bool]] = None,
        skip_retry: float = 5.0,
    ) -> None:
        from services import sha_backfill

        self._factory = client_factory
        self._interval = interval
        self._max_backoff = max_backoff
        self._is_blocked = is_blocked or default_is_blocked
        self._backfill_done = backfill_done or sha_backfill.backfill_done
        self._configured = configured or (lambda: True)
        self._skip_retry = skip_retry
        self._skipped = False       # last attempt waited on the backfill or a logger pull: try again soon
        self.delay = interval
        self._state = "off"
        self._pass_lock = threading.Lock()
        self._wake = threading.Event()
        self._stop = threading.Event()
        self._thread: Optional[threading.Thread] = None

    def run_once(self) -> Optional[PassResult]:
        """One pass, if nothing else is running and nothing needs the connection."""
        if not self._pass_lock.acquire(blocking=False):
            return None
        try:
            self._skipped = False
            if not self._backfill_done() or self._is_blocked():
                self._skipped = True
                return None
            client = self._factory()
            if client is None:
                self._state = "signed_out" if self._configured() else "off"
                return None
            self._state = "syncing"
            try:
                result = run_pass(client)
            except Exception:
                logger.exception("Sync pass failed")
                result = PassResult(stopped="error")        # never leave the status on "syncing"
            self._finish(result)
            return result
        finally:
            self._pass_lock.release()

    def _finish(self, result: PassResult) -> None:
        if result.stopped is None:
            self._state, self.delay = "idle", self._interval
        elif result.stopped in ("unreachable", "error"):
            self._state, self.delay = "offline", min(self.delay * 2, self._max_backoff)
        elif result.stopped == "unauthorized":
            self._state, self.delay = "signed_out", self._interval
        else:
            self._state, self.delay = "update_required", self._interval

    def status(self) -> dict:
        state = sync_state.load()
        queued = sum(
            1 for r in session_store.list_sessions()
            if r["upload_requested"] and r["remote_rev"] is None and not r.get("pending_delete")
        )
        return {
            "state": self._state, "last_sync": state["last_sync"],
            "queued_uploads": queued, "notices": state["notices"],
        }

    def request_pass(self) -> None:
        self._wake.set()

    def start(self) -> None:
        if self._thread is not None and self._thread.is_alive():
            return
        self._stop.clear()
        self._wake.set()                     # the first pass is at launch, not one interval later
        self._thread = threading.Thread(target=self._loop, name="team-sync", daemon=True)
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()
        self._wake.set()
        if self._thread is not None:
            self._thread.join(timeout=5)
            self._thread = None

    def _loop(self) -> None:
        while not self._stop.is_set():
            self._wake.wait(self._skip_retry if self._skipped else self.delay)
            self._wake.clear()
            if self._stop.is_set():
                break
            try:
                self.run_once()
            except Exception:
                logger.exception("Sync pass failed")
