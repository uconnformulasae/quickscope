"""GitHub's OAuth device flow, so people can sign in without a web page of our own.

The laptop shows a short code; the person types it at github.com/login/device; we poll
until GitHub hands back a token, which is traded for a team-server token and then dropped.
"""

from __future__ import annotations

import httpx

DEVICE_CODE_URL = "https://github.com/login/device/code"
ACCESS_TOKEN_URL = "https://github.com/login/oauth/access_token"
SCOPE = "read:org"           # needed to check membership of the team's organization
_JSON = {"Accept": "application/json"}

_ERRORS = {
    "expired_token": "The sign-in code expired. Start again.",
    "access_denied": "Sign-in was cancelled on GitHub.",
}


class GitHubUnavailable(Exception):
    """GitHub could not be reached or answered with something unusable."""


def make_http() -> httpx.Client:
    return httpx.Client(timeout=10)


def start(client_id: str) -> dict:
    """Ask GitHub for a code to show the user."""
    try:
        res = make_http().post(DEVICE_CODE_URL, data={"client_id": client_id, "scope": SCOPE}, headers=_JSON)
        body = res.json()
        return {
            "device_code": body["device_code"], "user_code": body["user_code"],
            "verification_uri": body["verification_uri"], "expires_in": int(body["expires_in"]),
            "interval": int(body["interval"]),
        }
    except (httpx.HTTPError, KeyError, ValueError, TypeError) as exc:
        raise GitHubUnavailable(str(exc)) from exc


def poll(client_id: str, device_code: str, interval: int = 5) -> dict:
    """``{"status": "pending"|"ok"|"error", ...}`` for one check of the sign-in."""
    try:
        res = make_http().post(
            ACCESS_TOKEN_URL, headers=_JSON,
            data={"client_id": client_id, "device_code": device_code,
                  "grant_type": "urn:ietf:params:oauth:grant-type:device_code"},
        )
        body = res.json()
    except (httpx.HTTPError, ValueError) as exc:
        raise GitHubUnavailable(str(exc)) from exc
    if body.get("access_token"):
        return {"status": "ok", "access_token": body["access_token"]}
    error = body.get("error", "")
    if error == "authorization_pending":
        return {"status": "pending", "interval": interval}
    if error == "slow_down":
        return {"status": "pending", "interval": interval + 5}
    return {"status": "error", "error": _ERRORS.get(error) or body.get("error_description") or "GitHub refused the sign-in."}
