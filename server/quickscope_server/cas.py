"""UConn CAS single sign-on: is this one-time ticket real, and whose NetID is it.

A person logs in at ``<cas>/login?service=<address>``; CAS sends their browser to that address
with ``ticket=ST-...``. The laptop passes the ticket here and we ask CAS (``serviceValidate``,
for the same address) who it belongs to. A ticket is single-use and made for one exact address.
"""

from __future__ import annotations

import re
import xml.etree.ElementTree as ET
from typing import Optional, Protocol

import httpx

from quickscope_server.config import Settings

CAS_NS = {"cas": "http://www.yale.edu/tp/cas"}
MAX_ANSWER_BYTES = 64 * 1024

# The only address a laptop may sign in with: its own backend on this machine. Without this, a
# ticket a person earned at some other site could be handed to us and replayed as theirs.
_SERVICE = re.compile(r"http://localhost:\d{2,5}/api/sync/cas/callback\?state=[A-Za-z0-9_-]{16,64}")
_TICKET = re.compile(r"ST-[A-Za-z0-9._~-]{1,250}")
_NETID = re.compile(r"[a-z0-9][a-z0-9._-]{1,63}")


class CasUnavailable(Exception):
    """CAS could not be reached, or answered with something that is not a CAS answer."""


class CasClient(Protocol):
    def validate(self, ticket: str, service: str) -> Optional[str]: ...


def valid_service(url: str) -> bool:
    return _SERVICE.fullmatch(url) is not None


def valid_ticket(ticket: str) -> bool:
    return _TICKET.fullmatch(ticket) is not None


class HttpCasClient:
    def __init__(self, settings: Settings, http: Optional[httpx.Client] = None) -> None:
        self._base = settings.cas_server_url
        self._http = http or httpx.Client(timeout=10, follow_redirects=False)

    def validate(self, ticket: str, service: str) -> Optional[str]:
        """The lower-case NetID the ticket belongs to, or None if CAS does not accept it."""
        if not valid_ticket(ticket):
            return None
        try:
            res = self._http.get(f"{self._base}/serviceValidate", params={"service": service, "ticket": ticket})
        except httpx.HTTPError as exc:
            raise CasUnavailable(str(exc) or type(exc).__name__) from exc
        if res.status_code != 200 or len(res.content) > MAX_ANSWER_BYTES:
            raise CasUnavailable(f"CAS answered {res.status_code}")
        body = res.content
        if b"<!DOCTYPE" in body.upper() or b"<!ENTITY" in body.upper():
            raise CasUnavailable("CAS answered with a document type")
        try:
            root = ET.fromstring(body)
        except ET.ParseError as exc:
            raise CasUnavailable("CAS did not answer with XML") from exc
        success = root.find("cas:authenticationSuccess", CAS_NS)
        if success is None:
            if root.find("cas:authenticationFailure", CAS_NS) is None:
                raise CasUnavailable("CAS answered with something unexpected")
            return None
        netid = (success.findtext("cas:user", default="", namespaces=CAS_NS) or "").strip().lower()
        return netid if _NETID.fullmatch(netid) else None
