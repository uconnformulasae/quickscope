"""Team sync routes: status, UConn NetID sign-in, upload requests and team deletes.

The token never leaves the backend: the frontend only ever sees who is signed in.
"""

from __future__ import annotations

import re
from html import escape

from fastapi import APIRouter, HTTPException, Query, Request
from fastapi.responses import HTMLResponse
from pydantic import BaseModel, ConfigDict

from sanitize import REQUIRED_DETAILS, InvalidInput, clean_multiline, clean_text, validate_event_type, validate_weather
from services import cas_sign_in, session_store, sync_files, sync_runtime, sync_state, token_store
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
def sign_in_start(request: Request) -> dict:
    """Begin the UConn NetID sign-in: returns the UConn login address to open in the browser."""
    _, team = _team_client()
    try:
        cas_url = team.meta().get("cas_server_url")
    except SyncError:
        raise HTTPException(502, "Can't reach the team server. Check the address and your connection.")
    if not cas_sign_in.is_https(cas_url):
        raise HTTPException(502, "The team server gave an unusable UConn login address. It may need updating.")
    return cas_sign_in.start(cas_url, cas_sign_in.own_port(request.url.port))


_REFUSALS = {
    "invalid_ticket": "UConn didn't accept that login. Start the sign-in again.",
    "bad_service": "This version of QuickScope can't sign in to the team server. Update QuickScope and try again.",
    "disabled": "Your team account has been disabled. Ask a team admin.",
    "cas_unavailable": "Can't reach UConn's login service right now. Try again in a few minutes.",
}


def _refusal(exc: SyncError) -> str:
    """Why the server said no, in words. (A 401 or 403 carries its reason as the message.)"""
    detail = getattr(exc, "detail", None) or str(exc)
    if detail in _REFUSALS:
        return _REFUSALS[detail]
    status = getattr(exc, "status", None)
    return f"The team server couldn't sign you in{f' (error {status})' if status else ''}."


def _page(message: str, ok: bool) -> HTMLResponse:
    title = "Signed in" if ok else "Sign-in didn't finish"
    html = (
        "<!doctype html><meta charset='utf-8'><title>QuickScope</title>"
        "<body style='font-family:system-ui;max-width:32rem;margin:15vh auto;padding:0 1rem'>"
        f"<h2>{title}</h2><p>{escape(message)}</p></body>"
    )
    return HTMLResponse(html, status_code=200 if ok else 400,
                        headers={"Cache-Control": "no-store", "Referrer-Policy": "no-referrer"})


@router.get("/sync/cas/callback")
def cas_callback(state: str = "", ticket: str = "") -> HTMLResponse:
    """Where UConn sends the browser after a NetID login. The ticket goes to the team server
    and is dropped; the page only says how it went."""
    service = cas_sign_in.claim(state)
    if service is None:
        return _page("This sign-in expired or was already used. Go back to QuickScope and start again.", False)
    url = sync_runtime.server_url()
    if not ticket:
        message = "The sign-in wasn't finished at UConn. Start again from QuickScope."
    elif not url:
        message = _NEEDS_ADDRESS
    else:
        try:
            signed = sync_runtime.make_client(url, None).cas_sign_in(ticket, service)   # the ticket is used once and dropped
            _remember_sign_in(url, signed)
        except SyncUnreachable:
            message = "Can't reach the team server. Check the address and your connection."
        except SyncError as exc:
            message = _refusal(exc)
        else:
            cas_sign_in.finish(state, {"status": "signed_in", "user": sync_state.load()["user"]})
            return _page("You're signed in to QuickScope. You can close this tab.", True)
    cas_sign_in.finish(state, {"status": "error", "error": message})
    return _page(message, False)


def _remember_sign_in(url: str, signed: dict) -> None:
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


class PollRequest(BaseModel):
    state: str


@router.post("/sync/sign-in/poll")
def sign_in_poll(body: PollRequest) -> dict:
    return cas_sign_in.poll(body.state)


@router.post("/sync/sign-out")
def sign_out() -> dict:
    token_store.clear_token()
    sync_state.reset()
    return {"ok": True}


# ─── Upload to team (manual) ─────────────────────────────────────────────────


class UploadDetails(BaseModel):
    """Details filled in on the upload form, applied to every session in the request."""

    model_config = ConfigDict(extra="forbid")

    event_type: str = ""
    track_name: str = ""
    driver_name: str = ""
    vehicle_name: str = ""
    weather: str = ""
    notes: str = ""


class UploadRequest(BaseModel):
    ids: list[str]
    details: UploadDetails | None = None


def _clean_details(details: UploadDetails) -> dict:
    sent = details.model_dump(exclude_unset=True)
    try:
        out = {}
        for key, value in sent.items():
            if key == "event_type":
                out[key] = validate_event_type(value)
            elif key == "weather":
                out[key] = validate_weather(value)
            elif key == "notes":
                out[key] = clean_multiline(value, max_len=10_000, field="Notes")
            else:
                out[key] = clean_text(value, max_len=200, field=key.replace("_", " ").capitalize())
        return out
    except InvalidInput as exc:
        raise HTTPException(422, str(exc))


@router.post("/sync/upload")
def upload_to_team(body: UploadRequest) -> dict:
    """Mark sessions to upload. Nothing leaves this laptop unless it is asked for here."""
    if not sync_runtime.is_configured():
        raise HTTPException(400, _NEEDS_ADDRESS)
    if sync_runtime.signed_in_user() is None:
        raise HTTPException(400, _NEEDS_SIGN_IN)
    details = _clean_details(body.details) if body.details else {}
    queued: list[str] = []
    skipped: list[str] = []
    eligible = []
    for session_id in body.ids:
        row = session_store.get_session(session_id)
        has_file = row is not None and session_store.resolve_session_path(row) is not None
        if row is None or not has_file or not row.get("sha256") or row["remote_rev"] is not None:
            skipped.append(session_id)       # unknown, no file here, or already on the server
            continue
        missing = session_store.missing_details({**row, **details})
        if missing:                          # checked for all before any is changed
            raise HTTPException(422, f"{', '.join(missing)} {'is' if len(missing) == 1 else 'are'} required to upload {row['filename']}.")
        eligible.append(session_id)
    for session_id in eligible:
        session_store.update_session(session_id, upload_requested=True, **details)
        queued.append(session_id)
    if queued:
        sync_runtime.request_pass()
    return {"queued": queued, "skipped": skipped}


@router.post("/sync/download/{session_id}")
async def add_to_this_computer(session_id: str) -> dict:
    """Download a team session's file without opening it."""
    from routes.sessions import _download_from_team, _with_sync_state

    entry = session_store.get_session(session_id)
    if entry is None:
        raise HTTPException(404, "Session not found")
    if session_store.resolve_session_path(entry) is None:
        await _download_from_team(session_id, entry)
    return _with_sync_state(session_store.get_session(session_id) or entry)


# ─── Deleted sessions and restore (admins) ───────────────────────────────────

_SHA256 = re.compile(r"[0-9a-f]{64}")
_ADMINS_RESTORE = "Only team admins can see and restore deleted sessions. Sign in as an admin first."


def _ask_as_admin(call, refusal: str = _ADMINS_RESTORE):  # noqa: ANN001, ANN202
    """Run ``call(client)`` against the team server for a signed-in admin, explaining failures."""
    user = sync_runtime.signed_in_user()
    client = sync_runtime.current_client()
    if user is None or user["role"] != "admin" or client is None:
        raise HTTPException(403, refusal)
    try:
        return call(client)
    except SyncUnreachable:
        raise HTTPException(502, "Can't reach the team server. Check your connection and try again.")
    except SyncUnauthorized:
        raise HTTPException(401, "Your sign-in has expired. Please sign in to the team server again.")
    except SyncForbidden:
        raise HTTPException(403, refusal)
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


# ─── Team log (admins) ───────────────────────────────────────────────────────


@router.get("/sync/activity")
def team_activity(before: int | None = Query(None, ge=1)) -> dict:
    """Who did what to the team library, as the server recorded it."""

    def ask(client):  # noqa: ANN001, ANN202
        try:
            return client.activity(before)
        except SyncRejected as exc:
            if exc.status == 404:            # a server from before the log has no such address
                raise HTTPException(404, "Update the team server to see the log.")
            raise

    return _ask_as_admin(ask, "Only team admins can see the team log.")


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
