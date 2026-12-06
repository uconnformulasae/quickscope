"""Team sync routes: status, GitHub sign-in, upload requests and team deletes.

The token never leaves the backend: the frontend only ever sees who is signed in.
"""

from __future__ import annotations

import re

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from services import github_device_flow, session_store, sync_runtime, sync_state, token_store
from services.sync_client import SyncError, SyncForbidden, SyncRejected, SyncUnauthorized, SyncUnreachable
from services.sync_index import derive_sync_state

router = APIRouter(prefix="/api")

_NEEDS_ADDRESS = "Set the team server address first."
_NEEDS_SIGN_IN = "Sign in to the team server first."


def _queued_uploads() -> int:
    return sum(
        1 for r in session_store.list_sessions()
        if r["upload_requested"] and r["remote_rev"] is None and not r.get("pending_delete")
    )


@router.get("/sync/status")
def sync_status() -> dict:
    configured = sync_runtime.is_configured()
    user = sync_runtime.signed_in_user() if configured else None
    state = sync_state.load()
    if not configured:
        phase = "off"
    elif user is None:
        phase = "signed_out"
    else:
        running = sync_runtime.runner_status()
        # Until the first pass has run the runner has no opinion yet: signed in means idle.
        phase = running["state"] if running and running["state"] not in ("off", "signed_out") else "idle"
    return {
        "configured": configured,
        "signed_in": user is not None,
        "user": user,
        "state": phase,
        "last_sync": state["last_sync"],
        "queued_uploads": _queued_uploads(),
        "notices": state["notices"],
    }


@router.post("/sync/now")
def sync_now() -> dict:
    sync_runtime.request_pass()
    return {"ok": True}


@router.post("/sync/notices/clear")
def clear_notices() -> dict:
    sync_state.clear_notices()
    return {"ok": True}


# ─── Sign-in ─────────────────────────────────────────────────────────────────


def _team_client():  # noqa: ANN202
    url = sync_runtime.server_url()
    if not url:
        raise HTTPException(400, _NEEDS_ADDRESS)
    return url, sync_runtime.make_client(url, None)


@router.post("/sync/sign-in/start")
def sign_in_start() -> dict:
    """Begin GitHub's device flow: returns the code the person types at github.com/login/device."""
    _, team = _team_client()
    try:
        client_id = team.meta()["github_client_id"]
    except (SyncError, KeyError):
        raise HTTPException(502, "Can't reach the team server. Check the address and your connection.")
    try:
        return github_device_flow.start(client_id)
    except github_device_flow.GitHubUnavailable:
        raise HTTPException(502, "Can't reach GitHub right now. Check your connection and try again.")


_REFUSALS = {
    "not_in_org": "Your GitHub account isn't a member of the team's organization.",
    "not_our_app": "GitHub gave a token for a different app. Start the sign-in again.",
    "disabled": "Your team account has been disabled. Ask a team admin.",
}


def _refusal(exc: SyncError) -> str:
    """Why the server said no, in words. (A 401 or 403 carries its reason as the message.)"""
    detail = getattr(exc, "detail", None) or str(exc)
    return _REFUSALS.get(detail, f"The team server refused the sign-in ({detail or 'no reason given'}).")


class PollRequest(BaseModel):
    device_code: str
    interval: int = 5


@router.post("/sync/sign-in/poll")
def sign_in_poll(body: PollRequest) -> dict:
    url, team = _team_client()
    try:
        client_id = team.meta()["github_client_id"]
        result = github_device_flow.poll(client_id, body.device_code, body.interval)
    except (SyncError, KeyError):
        raise HTTPException(502, "Can't reach the team server. Check the address and your connection.")
    except github_device_flow.GitHubUnavailable:
        raise HTTPException(502, "Can't reach GitHub right now. Check your connection and try again.")
    if result["status"] != "ok":
        return result
    try:
        signed = team.github_sign_in(result["access_token"])   # the GitHub token is used once and dropped
    except SyncUnreachable:
        raise HTTPException(502, "Can't reach the team server. Check the address and your connection.")
    except SyncError as exc:
        return {"status": "error", "error": _refusal(exc)}
    previous = sync_state.load()["server"]
    if previous and previous != url:
        session_store.forget_server()           # revisions and links from another server mean nothing here
        sync_state.reset()
    token_store.save_token(signed["api_token"])
    state = sync_state.load()
    state["server"] = url
    state["user"] = {"login": signed["user"]["login"], "role": signed["user"]["role"]}
    sync_state.save(state)
    sync_runtime.request_pass()
    return {"status": "signed_in", "user": state["user"]}


@router.post("/sync/sign-out")
def sign_out() -> dict:
    token_store.clear_token()
    sync_state.reset()
    return {"ok": True}


# ─── Upload to team (manual) ─────────────────────────────────────────────────


class UploadRequest(BaseModel):
    ids: list[str]


@router.post("/sync/upload")
def upload_to_team(body: UploadRequest) -> dict:
    """Mark sessions to upload. Nothing leaves this laptop unless it is asked for here."""
    if not sync_runtime.is_configured():
        raise HTTPException(400, _NEEDS_ADDRESS)
    if sync_runtime.signed_in_user() is None:
        raise HTTPException(400, _NEEDS_SIGN_IN)
    queued: list[str] = []
    skipped: list[str] = []
    for session_id in body.ids:
        row = session_store.get_session(session_id)
        has_file = row is not None and session_store.resolve_session_path(row) is not None
        if row is None or not has_file or not row.get("sha256") or row["remote_rev"] is not None:
            skipped.append(session_id)       # unknown, no file here, or already on the server
            continue
        session_store.update_session(session_id, upload_requested=True)
        queued.append(session_id)
    if queued:
        sync_runtime.request_pass()
    return {"queued": queued, "skipped": skipped}


# ─── Deleted sessions and restore (admins) ───────────────────────────────────

_SHA256 = re.compile(r"[0-9a-f]{64}")
_ADMINS_RESTORE = "Only team admins can see and restore deleted sessions. Sign in as an admin first."


def _ask_as_admin(call):  # noqa: ANN001, ANN202
    """Run ``call(client)`` against the team server for a signed-in admin, explaining failures."""
    user = sync_runtime.signed_in_user()
    client = sync_runtime.current_client()
    if user is None or user["role"] != "admin" or client is None:
        raise HTTPException(403, _ADMINS_RESTORE)
    try:
        return call(client)
    except SyncUnreachable:
        raise HTTPException(502, "Can't reach the team server. Check your connection and try again.")
    except SyncUnauthorized:
        raise HTTPException(401, "Your sign-in has expired. Please sign in to the team server again.")
    except SyncForbidden:
        raise HTTPException(403, _ADMINS_RESTORE)
    except SyncRejected as exc:
        if exc.status == 410:
            raise HTTPException(410, "Its file is no longer on the team server, so it can't be restored.")
        if exc.status == 404 and exc.detail == "not_found":
            raise HTTPException(404, "That session is not on the team server.")
        raise HTTPException(502, f"The team server couldn't do that (error {exc.status}). It may need updating.")
    except SyncError as exc:
        raise HTTPException(502, f"The team server couldn't do that ({exc}).")


@router.get("/sync/deleted")
def deleted_sessions() -> dict:
    return {"sessions": _ask_as_admin(lambda client: client.deleted_sessions())}


@router.post("/sync/deleted/{sha256}/restore")
def restore_deleted(sha256: str) -> dict:
    """Bring a deleted session back for the whole team."""
    if not _SHA256.fullmatch(sha256):
        raise HTTPException(400, "That isn't a session id.")
    _ask_as_admin(lambda client: client.restore_session(sha256))
    sync_runtime.request_pass()
    return {"ok": True}


# ─── Delete for team ─────────────────────────────────────────────────────────


@router.post("/sessions/{session_id}/delete-for-team")
def delete_for_team(session_id: str) -> dict:
    """Delete a session for everyone on the team (admins only). Never touches any laptop's file."""
    user = sync_runtime.signed_in_user()
    if user is None or user["role"] != "admin":
        raise HTTPException(403, "Only team admins can delete a session for the whole team. Sign in as an admin first.")
    row = session_store.get_session(session_id)
    if row is None:
        raise HTTPException(404, "Session not found")
    if row["remote_rev"] is None:
        raise HTTPException(400, "This session isn't on the team server, so there is nothing to delete there.")
    updated = session_store.update_session(session_id, pending_delete=True)
    sync_runtime.request_pass()
    has_file = session_store.resolve_session_path(updated) is not None
    return {**updated, "sync_state": derive_sync_state(updated, has_file)}
