"""Talking to GitHub: is this token ours, whose is it, and are they in the org."""

from __future__ import annotations

from typing import Optional, Protocol

import httpx

from quickscope_server.config import Settings

API = "https://api.github.com"


class GitHubClient(Protocol):
    def token_belongs_to_app(self, token: str) -> bool: ...
    def get_login(self, token: str) -> str: ...
    def is_org_member(self, token: str, login: str, org: str) -> bool: ...


class HttpGitHubClient:
    def __init__(self, settings: Settings, http: Optional[httpx.Client] = None) -> None:
        self._settings = settings
        self._http = http or httpx.Client(timeout=10)

    def token_belongs_to_app(self, token: str) -> bool:
        """True only if GitHub issued ``token`` to *our* OAuth app.

        A token a member granted to some other app is refused: without this check, any
        app they ever authorised could be replayed here.
        """
        res = self._http.post(
            f"{API}/applications/{self._settings.github_client_id}/token",
            auth=(self._settings.github_client_id, self._settings.github_client_secret),
            json={"access_token": token},
            headers={"Accept": "application/vnd.github+json"},
        )
        return res.status_code == 200

    def get_login(self, token: str) -> str:
        res = self._http.get(f"{API}/user", headers=_bearer(token))
        res.raise_for_status()
        return str(res.json()["login"])

    def is_org_member(self, token: str, login: str, org: str) -> bool:
        res = self._http.get(f"{API}/user/memberships/orgs/{org}", headers=_bearer(token))
        return res.status_code == 200 and res.json().get("state") == "active"


def _bearer(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}", "Accept": "application/vnd.github+json"}
