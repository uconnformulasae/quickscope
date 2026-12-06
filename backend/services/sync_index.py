"""What the sync loop shows and does for a session, derived from the index row.

The state is never stored, so it cannot disagree with the facts it comes from.
"""

from __future__ import annotations

from typing import Optional


def record_landed_hash(session_id: str, sha256: str) -> Optional[dict]:
    """Store the hash of the file that just landed for ``session_id``.

    If the row already had a *different* hash, the file under it is now a different
    session: its link to the server (``remote_rev``), unsent edits and upload request
    are dropped, so edits can never be pushed to a server session whose bytes it no
    longer has. The same hash (or none yet) just records it.
    """
    from services import session_store

    current = session_store.get_session(session_id)
    if current is None:
        return None
    changes: dict = {"sha256": sha256}
    if current.get("sha256") not in (None, sha256):
        changes.update(remote_rev=None, dirty=[], upload_requested=False, pending_delete=False)
    return session_store.update_session(session_id, **changes)


def derive_sync_state(entry: dict, has_file: bool) -> str:
    """One of: local_only, queued, synced, edited, on_server, missing, deleting."""
    if entry.get("pending_delete"):
        return "deleting"
    on_server = entry.get("remote_rev") is not None
    if has_file:
        if on_server:
            return "edited" if entry.get("dirty") else "synced"
        return "queued" if entry.get("upload_requested") else "local_only"
    # No file here: either it only exists on the server, or it is gone everywhere.
    return "on_server" if on_server else "missing"
