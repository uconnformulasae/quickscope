# Sign-in with a UConn NetID (CAS) — build design

Dec 5, 2026 · Changes the sign-in part of `2026-12-02-sync-server-design.md`. Everything else there stands.

## Intent

People sign in to the team server with their UConn NetID through UConn's CAS single sign-on. **GitHub sign-in is removed.** The guest-account idea is dropped. Every user is a UConn student, so a NetID is the identity.

## Decisions made with the user

- Remove GitHub sign-in entirely; CAS is the only way in.
- **Anyone who can sign in with a NetID may use the server as a `member`.** There is no team roster (the user's answer). The first `admin` is named with the admin command, and admins are the only ones who can delete or restore for the team.
- Follow the approach in the HQG guide (`github.com/Husky-Quantitative-Group/uconn-sso`): CAS base `https://login.uconn.edu/cas`, `GET /login?service=…`, then `GET /serviceValidate?service=…&ticket=…`, reading `cas:user`.

## What was checked against UConn's live CAS (Dec 5, 2026, no credentials used)

- `…/cas/login?service=<url>` shows the NetID login page for `http://localhost:3000/…`, `http://localhost:<any port>/…`, `http://127.0.0.1:…` and even `https://example.com/…`. UConn's pages describe no registration step for a service address.
- `…/cas/serviceValidate` answers with `cas:authenticationFailure code="INVALID_TICKET"` for a made-up ticket, in the `http://www.yale.edu/tp/cas` namespace.
- **Not checked:** a real login (needs a person's NetID). UConn's pages say apps should prefer Entra over CAS; the sign-in lives in one small module so it could be swapped.

## Approach

**The laptop is the CAS "service"; the sync server checks the ticket.** (Rejected: the server as the service. It needs a public https address, which does not exist before deployment, and it needs a code-confirmation page against login-link phishing.)

1. In Settings the person clicks **Sign in with UConn NetID**. The local backend makes a random one-time `state` and a service address `http://localhost:<backend port>/api/sync/cas/callback?state=<state>`, and the app opens `https://login.uconn.edu/cas/login?service=<that address>` in the system browser.
2. The person logs in at UConn. CAS redirects the browser to the service address (their own laptop) with `ticket=ST-…`.
3. The local backend matches `state` and sends `{ticket, service}` to the team server: `POST /v1/auth/cas`.
4. The team server accepts only a service address of exactly that shape, asks CAS to validate the ticket for that same address, reads the NetID, and returns an API token. The token is stored as before.
5. The browser tab says "Signed in, you can close this tab". The app, polling its own backend, shows the person signed in.

### Why it is safe enough
- A ticket is single-use and made for one exact address. The address is on the person's own machine, so a web page cannot collect the ticket.
- `state` (32 random bytes, single use, 10-minute life, in memory) stops a web page from pushing someone else's ticket into this laptop.
- The server refuses any service address that is not `http://localhost:<port>/api/sync/cas/callback?state=<16–64 url-safe characters>`. Without this, a ticket a person earned for another site could be replayed here.
- The server's CAS address is its own setting (`CAS_SERVER_URL`, default `https://login.uconn.edu/cas`), never taken from a request. Tickets must look like `ST-…`. The XML answer is rejected if it carries a DTD or entity.
- Anyone with a NetID is a member: **all UConn students can read the team's telemetry.** This is the user's choice; an allow-list would be a small later addition (`add-user`-style check at sign-in).

## Changes

Server: `users.github_login` becomes `users.netid` (new Alembic migration, lowercase compare); `POST /v1/auth/cas` replaces `POST /v1/auth/github`; `GET /v1/meta` returns `cas_server_url` instead of `github_client_id`; `github.py` and the `GITHUB_*` settings go; new `cas.py` (client, injectable for tests); admin CLI talks about NetIDs.

Laptop: `github_device_flow.py` goes; new `cas_sign_in.py` (pending logins, in memory); `POST /api/sync/sign-in/start` → `{state, login_url, expires_in, interval}`; `GET /api/sync/cas/callback`; `POST /api/sync/sign-in/poll {state}`; `SyncClient.cas_sign_in`. Settings shows "Sign in with UConn NetID".

Tests use a fake CAS. A manual real-login check is available: `QS_REAL_CAS=1` makes `server/tests/integration_app.py` use real UConn CAS.

## Non-goals
GitHub sign-in in any form; guest accounts; a team roster; sign-out of CAS (single logout); reading attributes other than the NetID.

## Left to the builder
Exact wording of messages and the callback page.
