"""``PUT /v1/blobs/{sha256}`` (verified upload) and ``GET`` (redirect to a short-lived download link)."""

from __future__ import annotations

import hashlib
import os
import re
import tempfile
from pathlib import Path

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import FileResponse, RedirectResponse
from sqlalchemy import select

from quickscope_server import activity, models
from quickscope_server.auth import current_user
from quickscope_server.blobs import DiskBlobStore

router = APIRouter(prefix="/v1")

_SHA_RE = re.compile(r"^[0-9a-f]{64}$")


def checked_sha(sha256: str) -> str:
    if not _SHA_RE.fullmatch(sha256):
        raise HTTPException(422, "bad_sha256")
    return sha256


@router.put("/blobs/{sha256}")
async def put_blob(sha256: str, request: Request, _user=Depends(current_user)) -> dict:
    """Store a file, but only if its bytes really hash to ``sha256``.

    An existing blob returns at once without reading the body. Otherwise the body is
    streamed to a temporary file and hashed as it arrives; a mismatch or a body past
    the size cap leaves nothing behind.
    """
    sha256 = checked_sha(sha256)
    store = request.app.state.blob_store
    cap = request.app.state.settings.max_blob_bytes

    if await run_in_threadpool(store.exists, sha256):
        return {"exists": True}

    declared = request.headers.get("content-length")
    if declared and declared.isdigit() and int(declared) > cap:
        raise HTTPException(413, "too_large")

    tmp_dir = request.app.state.settings.upload_tmp_dir
    fd, tmp_name = tempfile.mkstemp(prefix="upload-", dir=tmp_dir)
    tmp_path = Path(tmp_name)
    hasher = hashlib.sha256()
    size = 0
    try:
        with os.fdopen(fd, "wb") as out:
            async for chunk in request.stream():
                size += len(chunk)
                if size > cap:
                    raise HTTPException(413, "too_large")
                hasher.update(chunk)
                out.write(chunk)
        if size == 0:
            raise HTTPException(422, "empty")
        if hasher.hexdigest() != sha256:
            raise HTTPException(422, "hash_mismatch")
        await run_in_threadpool(store.put_file, sha256, tmp_path)
    finally:
        tmp_path.unlink(missing_ok=True)
    return {"exists": False}


@router.get("/blobs/{sha256}")
async def get_blob(sha256: str, request: Request, user=Depends(current_user)) -> RedirectResponse:
    """302 to a presigned URL, valid for 5 minutes, so the download skips this server."""
    sha256 = checked_sha(sha256)
    store = request.app.state.blob_store
    if not await run_in_threadpool(store.exists, sha256):
        raise HTTPException(404, "not_found")

    def note_download() -> None:
        with request.app.state.engine.begin() as conn:
            name = conn.execute(
                select(models.sessions.c.filename).where(models.sessions.c.sha256 == sha256)
            ).scalar_one_or_none()
            activity.record(conn, user, "downloaded", sha256, name or "")

    await run_in_threadpool(note_download)
    url = store.presigned_get_url(sha256, 300)
    if url.startswith("/"):                       # disk storage: the file is served from here
        url = str(request.base_url).rstrip("/") + url
    return RedirectResponse(url, status_code=302)


@router.get("/files/{sha256}")
async def get_file(sha256: str, request: Request, expires: str = "", sig: str = "") -> FileResponse:
    """A disk-stored file. No token: the signed, expiring link is the permission."""
    sha256 = checked_sha(sha256)
    store = request.app.state.blob_store
    if not isinstance(store, DiskBlobStore):
        raise HTTPException(404, "not_found")
    if not store.link_is_good(sha256, expires, sig):
        raise HTTPException(403, "bad_link")
    if not store.exists(sha256):
        raise HTTPException(404, "not_found")
    return FileResponse(store.path(sha256), media_type="application/octet-stream")
