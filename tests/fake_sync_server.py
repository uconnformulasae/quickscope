"""An in-memory stand-in for the team server, with the same behaviour as the real one.

It implements the ``SyncClient`` methods the sync loop uses, so loop tests need no
network. The real server is exercised separately in ``test_sync_integration.py``.
"""

from __future__ import annotations

import hashlib
from datetime import datetime, timezone
from pathlib import Path
from typing import Callable, Optional

from services.sync_client import (
    SyncConflict, SyncForbidden, SyncRejected, SyncUnauthorized, SyncUnreachable,
)

FIELDS = ("filename", "track_name", "driver_name", "vehicle_name", "recorded_at", "duration_s", "lap_count", "notes",
          "event_type", "weather")
TEXT_FIELDS = ("track_name", "driver_name", "vehicle_name", "notes", "event_type", "weather")
REQUIRED = ("event_type", "track_name", "driver_name")


def sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


class FakeServer:
    def __init__(self, role: str = "member", min_client_version: str = "0.0.0") -> None:
        self.role = role
        self.min_client_version = min_client_version
        self.rev = 0
        self.rows: dict[str, dict] = {}
        self.blobs: dict[str, bytes] = {}
        self.calls: list[str] = []
        self.max_page = 500          # pretend the server pages smaller than the client asks
        self.errors: dict[str, Exception] = {}   # method name -> raise this once
        self.persistent_errors: dict[str, Exception] = {}
        self.on_patch: Optional[Callable[[str, dict], None]] = None
        self.reject_blob_with: Optional[int] = None
        self.cas_calls: list[tuple[str, str]] = []
        self.log: list[dict] = []    # the team log
        self.activity_before = None
        self.caller = "me"           # the NetID this laptop is signed in as

    # ── helpers for tests ───────────────────────────────────────────────────────

    def add_remote(self, data: bytes, **fields) -> dict:
        digest = sha(data)
        self.blobs[digest] = data
        self.rev += 1
        row = {
            "sha256": digest, "size_bytes": len(data), "filename": "remote.xrk", "track_name": "", "driver_name": "",
            "vehicle_name": "", "recorded_at": None, "duration_s": None, "lap_count": None, "notes": "",
            "event_type": "", "weather": "", "uploaded_by": self.caller, "created_at": _now(), "updated_at": _now(), "deleted_at": None, "rev": self.rev,
        }
        row.update(fields)
        self.rows[digest] = row
        return row

    def touch(self, digest: str, **fields) -> None:
        self.rev += 1
        self.rows[digest].update(fields, rev=self.rev, updated_at=_now())

    def tombstone(self, digest: str) -> None:
        self.touch(digest, deleted_at=_now())

    def _maybe_fail(self, name: str) -> None:
        self.calls.append(name)
        if name in self.errors:
            raise self.errors.pop(name)
        if name in self.persistent_errors:
            raise self.persistent_errors[name]

    # ── SyncClient surface ──────────────────────────────────────────────────────

    def cas_sign_in(self, ticket: str, service: str) -> dict:
        self._maybe_fail("cas_sign_in")
        self.cas_calls.append((ticket, service))
        login = ticket.removeprefix("ST-")
        return {"api_token": f"api-{login}", "expires_at": "2027-03-02T00:00:00+00:00",
                "user": {"login": login, "role": self.role}}

    def blob_url(self, digest: str) -> str:
        self._maybe_fail("blob_url")
        if digest not in self.blobs:
            raise SyncRejected(404, "not_found")
        return f"https://files.example/blobs/{digest}"

    def meta(self) -> dict:
        self._maybe_fail("meta")
        return {"server_version": "test", "min_client_version": self.min_client_version, "cas_server_url": "https://login.uconn.edu/cas"}

    def changes(self, since: int, limit: int = 500) -> dict:
        self._maybe_fail("changes")
        limit = min(limit, self.max_page)
        later = sorted((r for r in self.rows.values() if r["rev"] > since), key=lambda r: r["rev"])
        page = later[:limit]
        return {"changes": [dict(r) for r in page], "next_since": page[-1]["rev"] if page else since,
                "more": len(later) > limit}

    def put_blob(self, digest: str, path: Path) -> bool:
        self._maybe_fail("put_blob")
        if self.reject_blob_with:
            raise SyncRejected(self.reject_blob_with, "too_large")
        exists = digest in self.blobs
        if not exists:
            self.blobs[digest] = Path(path).read_bytes()
        return exists

    def put_session(self, digest: str, body: dict) -> dict:
        self._maybe_fail("put_session")
        if digest in self.rows:
            return dict(self.rows[digest])
        if digest not in self.blobs:
            raise SyncConflict("blob_missing")
        if any(not str(body.get(k) or "").strip() for k in REQUIRED):
            raise SyncRejected(422, "event_type, track_name and driver_name are required")
        self.rev += 1
        row = {"sha256": digest, "uploaded_by": self.caller, "created_at": _now(), "updated_at": _now(),
               "deleted_at": None, "rev": self.rev, "size_bytes": body["size_bytes"]}
        for f in FIELDS:
            row[f] = body.get(f, "" if f in TEXT_FIELDS else None)
        self.rows[digest] = row
        return dict(row)

    def patch_session(self, digest: str, fields: dict) -> dict:
        self._maybe_fail("patch_session")
        if digest not in self.rows:
            raise SyncRejected(404, "not_found")
        if self.rows[digest]["deleted_at"]:
            raise SyncConflict("deleted")
        if self.rows[digest]["uploaded_by"] != self.caller and self.role != "admin":
            raise SyncForbidden("not_owner")
        if self.on_patch:
            self.on_patch(digest, fields)
        changed = {k: v for k, v in fields.items() if self.rows[digest][k] != v}
        if changed:
            self.touch(digest, **changed)
        return dict(self.rows[digest])

    def delete_session(self, digest: str) -> dict:
        self._maybe_fail("delete_session")
        if self.role != "admin":
            raise SyncForbidden("admin_only")
        if digest not in self.rows:
            raise SyncRejected(404, "not_found")
        if not self.rows[digest]["deleted_at"]:
            self.tombstone(digest)
        return dict(self.rows[digest])

    def deleted_sessions(self) -> list:
        self._maybe_fail("deleted_sessions")
        if self.role != "admin":
            raise SyncForbidden("admin_only")
        gone = sorted((r for r in self.rows.values() if r["deleted_at"]), key=lambda r: r["rev"], reverse=True)
        return [{**r, "restorable": r["sha256"] in self.blobs} for r in gone]

    def activity(self, before=None) -> dict:
        self._maybe_fail("activity")
        if self.role != "admin":
            raise SyncForbidden("admin_only")
        self.activity_before = before
        return {"entries": self.log, "more": False}

    def restore_session(self, digest: str) -> dict:
        self._maybe_fail("restore_session")
        if self.role != "admin":
            raise SyncForbidden("admin_only")
        if digest not in self.rows:
            raise SyncRejected(404, "not_found")
        if digest not in self.blobs:
            raise SyncRejected(410, "blob_gone")
        self.touch(digest, deleted_at=None)
        return dict(self.rows[digest])


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


__all__ = ["FakeServer", "sha", "SyncUnauthorized", "SyncUnreachable"]
