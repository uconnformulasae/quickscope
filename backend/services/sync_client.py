"""HTTP client for the team sync server. Every call can be retried safely."""

from __future__ import annotations

from pathlib import Path
from typing import Iterator, Optional

import httpx

META_TIMEOUT_S = 3
_DEFAULT_TIMEOUT = httpx.Timeout(connect=5, read=60, write=300, pool=5)
_CHUNK = 1 << 20


class SyncError(Exception):
    """Base for everything the sync client raises."""


class SyncUnreachable(SyncError):
    """No answer: no network, a timeout, or a dropped connection."""


class SyncUnauthorized(SyncError):
    """The token is missing, expired or revoked: the user has to sign in again."""


class SyncForbidden(SyncError):
    def __init__(self, detail: str = "") -> None:
        super().__init__(detail or "forbidden")
        self.detail = detail


class SyncConflict(SyncError):
    def __init__(self, detail: str = "") -> None:
        super().__init__(detail or "conflict")
        self.detail = detail


class SyncRejected(SyncError):
    def __init__(self, status: int, detail: str = "") -> None:
        super().__init__(f"{status}: {detail}" if detail else str(status))
        self.status = status
        self.detail = detail


def _detail(res: httpx.Response) -> str:
    try:
        detail = res.json().get("detail", "")
    except (ValueError, AttributeError):
        return res.text[:200]
    if isinstance(detail, list):  # request-validation errors arrive as a list
        return "; ".join(str(d.get("msg", d)) if isinstance(d, dict) else str(d) for d in detail)
    return str(detail)


def _file_chunks(path: Path) -> Iterator[bytes]:
    with open(path, "rb") as f:
        while chunk := f.read(_CHUNK):
            yield chunk


class SyncClient:
    def __init__(self, base_url: str, token: Optional[str], http: Optional[httpx.Client] = None) -> None:
        self._base = base_url.rstrip("/")
        self._token = token
        self._http = http or httpx.Client(timeout=_DEFAULT_TIMEOUT, follow_redirects=False)

    def _request(
        self, method: str, path: str, *, auth: bool = True, redirect_ok: bool = False, **kwargs,
    ) -> httpx.Response:
        headers = dict(kwargs.pop("headers", {}))
        if auth:
            if not self._token:
                raise SyncUnauthorized("not signed in")
            headers["Authorization"] = f"Bearer {self._token}"
        try:
            res = self._http.request(method, f"{self._base}{path}", headers=headers, **kwargs)
        except (httpx.TransportError, httpx.TimeoutException) as exc:
            raise SyncUnreachable(str(exc) or type(exc).__name__) from exc
        if res.status_code == 401:
            raise SyncUnauthorized(_detail(res))
        if res.status_code == 403:
            raise SyncForbidden(_detail(res))
        if res.status_code == 409:
            raise SyncConflict(_detail(res))
        if res.status_code >= 400:
            raise SyncRejected(res.status_code, _detail(res))
        if res.status_code >= 300 and not redirect_ok:
            raise SyncRejected(res.status_code, "unexpected redirect; check the team server address")
        return res

    def _json(self, method: str, path: str, **kwargs) -> dict:
        res = self._request(method, path, **kwargs)
        try:
            body = res.json()
        except ValueError:
            body = None
        if not isinstance(body, dict):
            raise SyncRejected(res.status_code, "the answer was not from a team server; check the address")
        return body

    def meta(self) -> dict:
        return self._json("GET", "/v1/meta", auth=False, timeout=httpx.Timeout(META_TIMEOUT_S))

    def cas_sign_in(self, ticket: str, service: str) -> dict:
        """Trade a UConn CAS ticket (made for ``service``) for an API token."""
        return self._json("POST", "/v1/auth/cas", auth=False, json={"ticket": ticket, "service": service})

    def changes(self, since: int, limit: int = 500) -> dict:
        return self._json("GET", "/v1/changes", params={"since": since, "limit": limit})

    def put_blob(self, sha: str, path: Path) -> bool:
        """Upload a file (streamed). True if the server already had it."""
        headers = {"Content-Length": str(path.stat().st_size), "Content-Type": "application/octet-stream"}
        return bool(self._json("PUT", f"/v1/blobs/{sha}", headers=headers, content=_file_chunks(path)).get("exists"))

    def blob_url(self, sha: str) -> str:
        """The presigned download link. The redirect is read, not followed."""
        res = self._request("GET", f"/v1/blobs/{sha}", redirect_ok=True, follow_redirects=False)
        if res.status_code != 302 or "location" not in res.headers:
            raise SyncRejected(res.status_code, "expected a redirect to the file")
        return res.headers["location"]

    def put_session(self, sha: str, row: dict) -> dict:
        return self._json("PUT", f"/v1/sessions/{sha}", json=row)

    def patch_session(self, sha: str, fields: dict) -> dict:
        return self._json("PATCH", f"/v1/sessions/{sha}", json=fields)

    def delete_session(self, sha: str) -> dict:
        return self._json("DELETE", f"/v1/sessions/{sha}")

    def deleted_sessions(self) -> list[dict]:
        """Sessions deleted for the team, newest first (admins only)."""
        rows = self._json("GET", "/v1/sessions/deleted").get("sessions")
        if not isinstance(rows, list):
            raise SyncRejected(200, "the answer was not from a team server; check the address")
        return rows

    def activity(self, before: Optional[int] = None) -> dict:
        """A page of the team log, newest first (admins only)."""
        params = {"before": before} if before is not None else {}
        body = self._json("GET", "/v1/activity", params=params)
        if not isinstance(body.get("entries"), list):
            raise SyncRejected(200, "the answer was not from a team server; check the address")
        return body

    def restore_session(self, sha: str) -> dict:
        return self._json("POST", f"/v1/sessions/{sha}/restore")
