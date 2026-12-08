# NetID (CAS) Sign-in Implementation Plan

> **For agentic workers:** execute task by task, test first. Nothing is committed unless the user asks.

**Goal:** Replace GitHub sign-in with UConn CAS (NetID) sign-in.
**Spec:** `docs/superpowers/specs/2026-12-05-netid-sign-in-design.md`

## Global constraints
- Service address shape the server accepts: `http://localhost:<port>/api/sync/cas/callback?state=<[A-Za-z0-9_-]{16,64}>`; anything else is `bad_service` (400).
- Server answers: `invalid_ticket` 401, `bad_service` 400, `disabled` 403, `cas_unavailable` 502. A new NetID becomes `member`.
- `state`: `secrets.token_urlsafe(32)`, single use, 10 minutes, in memory, at most 20 pending.
- No GitHub code, settings, docs or tests remain.

## Tasks
1. **Server: users keyed by NetID.** Migration `0002` renames `users.github_login` → `netid`; models, `tokens.User.netid`, `sessions_api` label, admin CLI (`set-role <netid>`, messages). Tests: schema, admin, auth rename; lowercase matching.
2. **Server: CAS client.** `cas.py`: `CasClient` protocol `validate(ticket, service) -> str | None` (raises `CasUnavailable`), `HttpCasClient` (`serviceValidate`, namespace `http://www.yale.edu/tp/cas`, rejects DOCTYPE/ENTITY, `ST-` tickets only), `valid_service(url)`. Settings: `CAS_SERVER_URL` (default UConn), GitHub settings removed. Tests with `httpx.MockTransport`.
3. **Server: endpoint.** `POST /v1/auth/cas`, meta returns `cas_server_url`; `create_app(settings, blob_store, cas, engine)`; delete `github.py` and its tests; conftest `FakeCas`; `integration_app.py` (fake CAS, `QS_REAL_CAS=1` for the real one); fix the double `include_router`.
4. **Laptop: client and sign-in module.** `SyncClient.cas_sign_in(ticket, service)`; `services/cas_sign_in.py` (start, callback, poll, expiry, single use); routes `sign-in/start`, `cas/callback`, `sign-in/poll`; refusal messages; delete `github_device_flow.py`; `FakeServer.cas_sign_in`; tests.
5. **Client UI.** `api.ts` types and calls; `TeamSyncSettings` wording and link; tests.
6. **Docs, real-server run, full suites.** Server README, design doc line, CONTEXT/AGENT/CI docs, workflow env; two-laptop run against the real server with a fake CAS; all suites.

## Review Focus
- A ticket made for another site must be refused (service shape).
- A callback with a wrong, reused or expired `state` must not sign anyone in.
- A disabled user must not get a token.
- CAS answering garbage, an error page, or a DTD must be a clean refusal, not a crash.
