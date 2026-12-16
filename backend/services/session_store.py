"""
Local session index backed by a JSON file.

Manages ./data/sessions.json and the ./data/sessions/ file cache.
Thread-safe via a simple lock since QuickScope is single-user.
"""

import threading
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Optional

from config import DATA_DIR
from sanitize import InvalidInput, sanitize_filename
from services.file_hash import sha256_file
from services.json_store import load_json, save_json

# Metadata that syncs to the team server (same names on both sides). Editing one of
# these locally marks it "dirty" until the sync loop has pushed it.
SYNCED_FIELDS = (
    "filename", "track_name", "driver_name", "vehicle_name",
    "recorded_at", "duration_s", "lap_count", "notes", "event_type", "weather",
)


def missing_details(entry: dict) -> list[str]:
    """Labels of the details an upload needs that this row lacks (see ``sanitize.REQUIRED_DETAILS``)."""
    from sanitize import REQUIRED_DETAILS

    return [label for key, label in REQUIRED_DETAILS.items() if not str(entry.get(key) or "").strip()]

SESSIONS_FILE = DATA_DIR / "sessions.json"
SESSIONS_DIR = DATA_DIR / "sessions"


def _ensure_dirs():
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    SESSIONS_DIR.mkdir(parents=True, exist_ok=True)


_lock = threading.Lock()


def ensure_sync_keys(entry: dict) -> dict:
    """Give an index row the sync keys older rows lack (never ``remote_id`` / ``sync_status``)."""
    entry.setdefault("sha256", None)
    entry.setdefault("remote_rev", None)
    entry.setdefault("dirty", [])
    entry.setdefault("upload_requested", False)
    entry.setdefault("pending_delete", False)
    entry.setdefault("notes", "")
    entry.setdefault("event_type", "")
    entry.setdefault("weather", "")
    entry.setdefault("uploaded_by", None)       # NetID of the team uploader; None until on the server
    return entry


def _load() -> list[dict]:
    _ensure_dirs()
    # An unreadable index is kept for recovery; start with an empty one.
    sessions = load_json(SESSIONS_FILE, lambda data: isinstance(data, list)) or []
    for s in sessions:
        ensure_sync_keys(s)
    return sessions


def _save(sessions: list[dict]):
    _ensure_dirs()
    save_json(SESSIONS_FILE, sessions, default=str)


def list_sessions() -> list[dict]:
    with _lock:
        return _load()


def get_session(session_id: str) -> Optional[dict]:
    with _lock:
        for s in _load():
            if s["id"] == session_id:
                return s
    return None


def find_by_filename(filename: str) -> Optional[dict]:
    """The session stored under ``filename``.

    Falls back to a case-insensitive match: Windows and default macOS volumes
    treat ``A.xrk`` and ``a.xrk`` as one file, so they must be one session.
    """
    folded = filename.casefold()
    fallback = None
    with _lock:
        for s in _load():
            if s["filename"] == filename:
                return s
            if fallback is None and s["filename"].casefold() == folded:
                fallback = s
    return fallback


def _new_entry(
    filename: str,
    source: str,
    now: str,
    aim_session_id: Optional[str] = None,
    track_name: str = "",
    driver_name: str = "",
    vehicle_name: str = "",
    recorded_at: Optional[str] = None,
    duration_s: float = 0,
    lap_count: int = 0,
    local_path: Optional[str] = None,
    index_status: Optional[str] = None,
    sha256: Optional[str] = None,
    notes: str = "",
    event_type: str = "",
    weather: str = "",
) -> dict:
    entry = {
        "id": str(uuid.uuid4()),
        "aim_session_id": aim_session_id or Path(filename).stem,
        "filename": filename,
        "local_path": local_path,
        "track_name": track_name,
        "driver_name": driver_name,
        "vehicle_name": vehicle_name,
        "recorded_at": recorded_at,
        "duration_s": duration_s,
        "lap_count": lap_count,
        "source": source,
        "created_at": now,
        "updated_at": now,
    }
    ensure_sync_keys(entry)
    entry["sha256"] = sha256
    entry["notes"] = notes
    entry["event_type"] = event_type
    entry["weather"] = weather
    if index_status is not None:
        entry["index_status"] = index_status
    return entry


def add_session(filename: str, source: str, **fields) -> dict:
    """Append a new session. ``fields`` are the optional keys of :func:`_new_entry`."""
    entry = _new_entry(filename, source, datetime.now(timezone.utc).isoformat(), **fields)
    with _lock:
        sessions = _load()
        sessions.append(entry)
        _save(sessions)
    return entry


def get_or_add_session(filename: str, source: str, **fields) -> tuple[dict, bool]:
    """The session stored under ``filename``, added (with ``fields``) if absent.

    Returns ``(entry, created)``. Lookup and insert happen under one lock; an
    existing entry is returned as it is. Names match as in
    :func:`find_by_filename`.
    """
    folded = filename.casefold()
    now = datetime.now(timezone.utc).isoformat()
    with _lock:
        sessions = _load()
        fallback = None
        for s in sessions:
            if s["filename"] == filename:
                return s, False
            if fallback is None and s["filename"].casefold() == folded:
                fallback = s
        if fallback is not None:
            return fallback, False
        entry = _new_entry(filename, source, now, **fields)
        sessions.append(entry)
        _save(sessions)
    return entry, True


def is_server_only(entry: dict) -> bool:
    """A session the team server knows that has no file on this laptop."""
    return entry.get("remote_rev") is not None and resolve_session_path(entry) is None


def free_filename(name: str, sha256: str) -> str:
    """``name``, or the first ``name_2`` / ``name_3`` ... that no row uses and that holds no
    other file: a file with different bytes is never overwritten."""
    stem, suffix = Path(name).stem, Path(name).suffix
    taken = {s["filename"].casefold() for s in list_sessions()}
    for n in range(1, 1000):
        candidate = name if n == 1 else f"{stem}_{n}{suffix}"
        if candidate.casefold() in taken:
            continue
        path = session_file_path(candidate)
        if not path.exists() or sha256_file(path) == sha256:
            return candidate
    raise ValueError(f"No free file name for {name}")


def match_incoming_file(filename: str, sha256: str) -> Optional[dict]:
    """The row a file arriving under ``filename`` belongs to, or None if it needs a new one.

    A team session with no file here is only matched by its bytes, never by its name:
    a different recording that happens to share the name must not take its row over.
    """
    same_name = find_by_filename(filename)
    if same_name is not None and (not is_server_only(same_name) or same_name.get("sha256") == sha256):
        return same_name
    return next((s for s in list_sessions() if s.get("sha256") == sha256 and is_server_only(s)), None)


def attach_file(session_id: str, path: Path) -> Optional[dict]:
    """``path`` is now this row's file. Where a file lives is local, so nothing becomes dirty."""
    return update_session(
        session_id, from_server=True, local_path=str(path), filename=path.name, aim_session_id=path.stem,
    )


def forget_server() -> None:
    """Cut every link to the previous team server. Rows with a file become local sessions;
    rows that only existed there are dropped. No file is touched."""
    with _lock:
        kept = []
        for entry in _load():
            if entry.get("remote_rev") is not None:
                if resolve_session_path(entry) is None:
                    continue
                entry.update(remote_rev=None, dirty=[], upload_requested=False)
            entry["pending_delete"] = False
            kept.append(entry)
        _save(kept)


def _unlink_from_team(entry: dict) -> bool:
    """The team no longer has this session. A row with a file here stays, as a session only
    on this laptop; False means there is no file, so the row has nothing left to show.
    Unsent edits stay ``dirty``: they go up if the session is restored."""
    path = resolve_session_path(entry)
    if path is None:
        return False
    entry.update(
        local_path=str(path), remote_rev=None, upload_requested=False, pending_delete=False,
        updated_at=datetime.now(timezone.utc).isoformat(),
    )
    return True


def release_from_team(session_id: str) -> None:
    """After a team delete: keep the row if its file is here, else remove it."""
    with _lock:
        sessions = _load()
        for entry in sessions:
            if entry["id"] == session_id:
                if not _unlink_from_team(entry):
                    sessions.remove(entry)
                _save(sessions)
                return


def update_session(session_id: str, *, from_server: bool = False, **fields) -> Optional[dict]:
    """Update a row. A local change to a synced field is remembered in ``dirty``;
    a change that came from the server (``from_server=True``) is not."""
    fields["updated_at"] = datetime.now(timezone.utc).isoformat()
    with _lock:
        sessions = _load()
        for s in sessions:
            if s["id"] == session_id:
                if not from_server:
                    for key in SYNCED_FIELDS:
                        if key in fields and fields[key] != s.get(key) and key not in s["dirty"]:
                            s["dirty"].append(key)
                s.update(fields)
                _save(sessions)
                return s
    return None


_LEGACY_KEYS = ("remote_id", "sync_status")


def migrate_legacy_entries() -> dict[str, int]:
    """Clean up sessions.json written by versions that synced with Railway.

    * Entries that only existed remotely (no file on disk) can never be opened
      now that cloud sync is gone, so they are dropped.
    * ``remote_id`` / ``sync_status`` bookkeeping keys are removed.
    * ``source: "railway"`` entries that do have a local file become
      ``manual_upload``.

    Idempotent; returns counts of what changed. Called once at startup.
    """
    pruned = cleaned = 0
    with _lock:
        sessions = _load()
        kept: list[dict] = []
        for s in sessions:
            legacy = s.get("sync_status") == "remote_only" or s.get("source") == "railway"
            if legacy and resolve_session_path(s) is None:
                pruned += 1
                continue
            touched = False
            for key in _LEGACY_KEYS:
                if key in s:
                    del s[key]
                    touched = True
            if s.get("source") == "railway":
                s["source"] = "manual_upload"
                touched = True
            cleaned += touched
            kept.append(s)
        if pruned or cleaned:
            _save(kept)
    return {"pruned": pruned, "cleaned": cleaned}


def delete_session(session_id: str) -> bool:
    with _lock:
        sessions = _load()
        filtered = [s for s in sessions if s["id"] != session_id]
        if len(filtered) == len(sessions):
            return False
        _save(filtered)
    return True


def session_file_path(filename: str) -> Path:
    _ensure_dirs()
    safe_name = Path(filename).name
    if not safe_name:
        raise ValueError("Invalid filename")
    resolved = (SESSIONS_DIR / safe_name).resolve()
    if not resolved.is_relative_to(SESSIONS_DIR.resolve()):
        raise ValueError("Invalid filename")
    return resolved


def resolve_session_path(entry: dict) -> Optional[Path]:
    """Return the on-disk session file, if present.

    Stored ``local_path`` values may be stale absolute paths from another OS
    (e.g. Windows paths when running in Docker/Linux). Fall back to the
    canonical file under the current ``SESSIONS_DIR``.
    """
    filename = entry.get("filename")
    if not filename:
        return None

    stored = entry.get("local_path")
    if stored:
        stored_path = Path(stored)
        if stored_path.is_file():
            return stored_path
    elif entry.get("remote_rev") is not None:
        # A session the team server knows, with no file on this laptop. Its name must not
        # pick up a different session's file that happens to be called the same.
        return None

    try:
        canonical = session_file_path(filename)
    except ValueError:
        return None

    if canonical.is_file():
        return canonical

    return None


def repair_session_path(session_id: str, entry: dict) -> Optional[Path]:
    """Like :func:`resolve_session_path`, but rewrite stale ``local_path`` in the index."""
    path = resolve_session_path(entry)
    if path is None:
        return None

    canonical = str(path)
    if entry.get("local_path") != canonical:
        update_session(session_id, local_path=canonical)
    return path


# ─── Applying what the team server says (used by the sync loop) ───────────────


def _clean_remote_filename(name: object, sha256: str) -> str:
    """A file name from the server made safe to use here. The server is shared by the whole team,
    so a name is untrusted: one that would escape the sessions folder (or break the pull) is replaced."""
    try:
        cleaned = sanitize_filename(name)
    except InvalidInput:
        cleaned = ""
    if not cleaned or Path(cleaned).stem in ("", ".", ".."):
        return f"session-{sha256[:8]}.xrk"
    return cleaned


def _server_value(field: str, row: dict):
    """A server value in the form the local index uses (no nulls for numbers or text)."""
    if field == "filename":
        return _clean_remote_filename(row.get("filename"), row.get("sha256") or "")
    value = row.get(field)
    if field in ("duration_s", "lap_count"):
        return 0 if value is None else value
    if field == "recorded_at":
        return value
    return "" if value is None else value


def _unique_filename(name: str, current: Optional[Path]) -> str:
    """``name``, or ``name_2`` / ``name_3`` ... if another file already has it (the pull rule)."""
    stem, suffix = Path(name).stem, Path(name).suffix
    for n in range(1, 1000):
        candidate = name if n == 1 else f"{stem}_{n}{suffix}"
        target = session_file_path(candidate)
        if not target.exists() or (current is not None and target.exists() and target.samefile(current)):
            return candidate
    return name


def unique_filename(name: str, current: Optional[Path] = None) -> str:
    """``name`` or the first free ``name_2`` / ``name_3`` ... in the sessions folder."""
    return _unique_filename(name, current)


def _set_remote_filename(entry: dict, new_name: str) -> None:
    if new_name == entry.get("filename"):
        return
    path = resolve_session_path(entry)
    if path is not None:
        final = _unique_filename(new_name, path)
        try:
            target = session_file_path(final)
            if not (target.exists() and target.samefile(path)):
                path.rename(target)
            entry["local_path"] = str(target)
        except OSError:
            return  # keep the old name rather than lose track of the file
        new_name = final
    entry["filename"] = new_name
    entry["aim_session_id"] = Path(new_name).stem


def _apply_server_fields(entry: dict, row: dict) -> None:
    """Copy server values onto a row, except fields with unsent local edits."""
    for field in SYNCED_FIELDS:
        if field in entry["dirty"]:
            continue
        value = _server_value(field, row)
        if field == "filename":
            _set_remote_filename(entry, value)
        else:
            entry[field] = value
    entry["remote_rev"] = row["rev"]
    entry["uploaded_by"] = row.get("uploaded_by")
    entry["upload_requested"] = False
    entry["updated_at"] = datetime.now(timezone.utc).isoformat()


def apply_remote_changes(rows: list[dict]) -> dict:
    """Apply one page of server changes in a single write of the index.

    * a new hash adds a row with no local file;
    * a known hash takes the server's values for every field that is not ``dirty``
      (a row we have a file for but never uploaded is simply linked to the server's);
    * a tombstone unlinks the row from the team. A row with a file here stays as a
      local session (a team delete never touches anyone's copy); one without is removed.

    Returns ``{"added", "updated", "removed", "renamed": [ids]}``.
    """
    counts = {"added": 0, "updated": 0, "removed": 0, "renamed": []}
    with _lock:
        sessions = _load()
        by_sha = {s["sha256"]: s for s in sessions if s.get("sha256")}
        now = datetime.now(timezone.utc).isoformat()
        for row in rows:
            digest = row["sha256"]
            local = by_sha.get(digest)
            if row.get("deleted_at"):
                if local is not None and local.get("remote_rev") is not None:
                    if _unlink_from_team(local):
                        counts["updated"] += 1
                    else:
                        sessions.remove(local)
                        by_sha.pop(digest)
                        counts["removed"] += 1
                continue
            if local is None:
                entry = _new_entry(
                    _server_value("filename", row), "manual_upload", now,
                    track_name=_server_value("track_name", row), driver_name=_server_value("driver_name", row),
                    vehicle_name=_server_value("vehicle_name", row), recorded_at=row.get("recorded_at"),
                    duration_s=_server_value("duration_s", row), lap_count=_server_value("lap_count", row),
                    sha256=digest, notes=_server_value("notes", row),
                    event_type=_server_value("event_type", row), weather=_server_value("weather", row),
                )
                entry["remote_rev"] = row["rev"]
                entry["uploaded_by"] = row.get("uploaded_by")
                sessions.append(entry)
                by_sha[digest] = entry
                counts["added"] += 1
            else:
                before = local.get("filename")
                _apply_server_fields(local, row)
                if local.get("filename") != before:
                    counts["renamed"].append(local["id"])
                counts["updated"] += 1
        if counts["added"] or counts["updated"] or counts["removed"]:
            _save(sessions)
    return counts


def adopt_server_row(session_id: str, row: dict) -> Optional[dict]:
    """Link a local row to the server row it matches (after an upload attempt).

    A dirty field whose local value equals the server's is clean now; one that differs
    stays dirty so it goes up as a PATCH; a field with no local edit takes the server's value.
    """
    with _lock:
        sessions = _load()
        for entry in sessions:
            if entry["id"] != session_id:
                continue
            for field in SYNCED_FIELDS:
                value = _server_value(field, row)
                if field in entry["dirty"]:
                    if entry.get(field) == value:
                        entry["dirty"].remove(field)
                elif field == "filename":
                    _set_remote_filename(entry, value)
                else:
                    entry[field] = value
            entry["remote_rev"] = row["rev"]
            entry["uploaded_by"] = row.get("uploaded_by")
            entry["upload_requested"] = False
            _save(sessions)
            return entry
    return None


def finish_patch(session_id: str, sent: dict, rev: int) -> Optional[dict]:
    """A PATCH succeeded: a field is clean only if its value is still what was sent."""
    with _lock:
        sessions = _load()
        for entry in sessions:
            if entry["id"] != session_id:
                continue
            for field, value in sent.items():
                if field in entry["dirty"] and entry.get(field) == value:
                    entry["dirty"].remove(field)
            entry["remote_rev"] = rev
            _save(sessions)
            return entry
    return None
