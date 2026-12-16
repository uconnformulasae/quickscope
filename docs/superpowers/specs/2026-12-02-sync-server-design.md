# QuickScope sync server — build design

Dec 2, 2026 · Builds on `2026-12-02-sync-server-architecture-source.md` (the team's system design, called **the source** below). Read the source first; this file only records what we build, in what order, and where we deliberately differ from it.

Replaces the earlier local-database ("Phase 1") work, which was set aside (backup: `~/Developer/FormulaSAE/quickscope-phase1-backup/`). The laptop keeps `sessions.json` and `data/sessions/`, as the source specifies.

## Intent

Every QuickScope install shares one team library of AiM sessions. The desktop app stays local-first and works offline at the track. Sessions are identified by the SHA-256 of their bytes. A small server (Caddy + FastAPI + Postgres, files on Cloudflare R2) holds the shared metadata and files; each laptop runs a sync loop inside its local backend.

## Goals, non-goals, anti-goals

Goals and non-goals are the source's, except **Goal 2 is changed** (see below): uploads are manual.

Anti-goals (a failure even if it works):
- A laptop loses its only copy of a session because of a sync, a team delete, or the duplicate-merge job.
- Sync traffic interferes with a logger pull or live view.
- The server accepts a file whose bytes don't match its hash, or accepts any request without a valid token (except `GET /v1/meta`).
- The packaged desktop app grows a server dependency it doesn't need, or fails to start offline.

## Decisions made with the user

- Build the source's design, not the earlier diagram or the earlier local-database work.
- **Uploads are manual.** Nothing leaves a laptop until the user clicks "Upload to team" on a session (multi-select allowed). Metadata and deletes still sync automatically for sessions already on the server.
- Uploads pass through the server (hash verified there); downloads are a presigned R2 link.
- ~~Sign-in is GitHub, as in the source.~~ **Replaced by UConn NetID (CAS) sign-in**: see `2026-12-05-netid-sign-in-design.md`. There is no GitHub sign-in and no GitHub organization check; anyone with a NetID is a `member`.
- The server and sync loop are specified in the source; the user does not want MinIO in production, server search, or resumable uploads in v1.

- **Two kinds of delete.** "Remove from this laptop" (anyone, low stakes: deletes the local file; a synced session stays in the list as *On server*; a never-uploaded session is deleted outright, as today). "Delete for team" (privileged roles only) soft-deletes on the server and **never touches any laptop's local file**: other installs drop the row from their library and keep the file.
- **Who can delete for the team: leads/admins only, not the uploader** (user's answer). There is **one privileged role, named `admin`** (user's answer; it replaces the source's `lead`). Roles are `member` and `admin`; admins can delete for the team, restore, and change roles.
- **No deployment.** The VM, R2 buckets, Caddy, deploy workflow, backups and restore drill are out of scope. Build Phases 0 to 3, plus a local Docker test setup (Postgres + MinIO) and a CI test job. No image publishing.
- Sync stays **off until a team server URL is set and the user signs in**; there is no default URL.

## My calls (change any of these)

1. **Local file after a team delete:** the source removes the row *and* the cached file when a tombstone arrives. Per the user's two-delete decision, we **keep the file on disk**, and a laptop that has it keeps the session listed as *Local only*; a laptop without the file drops the row. An admin restoring within 30 days (Settings → Team sync → deleted sessions, backed by `GET /v1/sessions/deleted`) links it again, and edits not yet pushed go up then.
3. **Manual upload state:** a new index key `upload_requested` (bool). The loop pushes only rows that have a local file, `remote_rev` null **and** `upload_requested`. The derived states become: *Local only* (no request), *Queued to upload* (requested), *Synced / Edited*, *On server*.
4. **`recorded_at` on the server is `timestamp without time zone`**, not `timestamptz`. Laptops store the logger's wall-clock time with no zone and display it as is; converting would shift displayed times.
5. **Token storage:** OS credential store via `keyring`; if no keyring backend exists (headless Linux), fall back to a `0600` file in the data dir with a warning. Never in `settings.json`.
6. **Duplicate-hash merge in the backfill** follows the source (keep the older row, remove the newer row and its file); it only fires when the SHA-256 matches, i.e. the bytes are identical, and it logs both names.
7. **Server does not parse files** (source non-goal). Integrity is the hash check plus the 256 MB cap.
8. Server code never imports `backend/`; client sync code lives in `backend/services/sync_client.py` and `sync_loop.py`.
9. Server dependencies (FastAPI, SQLAlchemy 2 + Alembic, psycopg, boto3, httpx) live in `server/pyproject.toml`; the desktop `requirements.txt` gains only `keyring`.

## Approaches considered

Server structure — **A. separate `server/` app (chosen, and what the source specifies)** vs B. one backend with a mode switch (rejected: ships the AiM connector, live view and local-only checks in a public image).
Sync model — the source's derived-state, per-field last-write-wins loop with a server-assigned `rev` cursor (chosen) vs an `updated_at` cursor (rejected in the source: laptop clocks drift).

## Phases and gates

Each phase ends in tests that can be re-run; the next starts when they pass.

| Phase | What | Gate |
| --- | --- | --- |
| 0 | Client groundwork, no network: new index keys (`sha256`, `remote_rev`, `dirty`, `upload_requested`, `pending_delete`); streaming hash at the three places a file lands; one-time backfill with duplicate merge; `dirty` marking from the indexer, rename route and metadata edits; `migrate_legacy_entries` keeps the new keys | Backend tests; existing suite still green |
| 1 | `server/` skeleton: config, Alembic migration for `users`, `api_tokens`, `sessions`, `rev_counter`; NetID sign-in (CAS ticket → NetID → API token, injectable CAS client for tests; first built as GitHub sign-in, replaced on 2026-12-05); token + role dependency; `GET /v1/meta`; admin CLI | Server tests against Postgres |
| 2 | Sync API: `changes`, `PUT/GET blobs`, `PUT/PATCH/DELETE sessions`, `restore`; `rev` assignment; R2/S3 adapter (MinIO in tests); `gc` job | API tests incl. concurrent `rev` ordering, idempotent retries, `422` on hash mismatch, role rules |
| 3 | Laptop: `sync_client`, `sync_loop` (pauses during pulls and live view), sign-in flow routes, upload-to-team, download-on-open with `.part` resume, remove-download, delete-for-team; UI: Settings sign-in, status badges, Upload to team (multi-select), On-server rows | Tests against the real server app in-process; client tests |
| 4 | **Not in scope** (deployment): compose for production, Caddyfile, deploy workflow, backups, restore drill. Only `compose.dev.yml` (Postgres + MinIO for tests), a CI test job and a short `server/README.md` are built | Tests run in CI |
| 5 | **Not in scope** (team test day) | — |

## Left to the team

All deployment: the VM, Cloudflare R2 buckets and keys, DNS, secrets, backups, the restore drill, the test day, and naming an owner. The source's open questions are not our concern for this build.

## Left to the builder

Module layout inside `server/quickscope_server/`; exact UI layout within `AGENT.md` rules; error wording; how the loop schedules itself, as long as the behaviour in the source holds.
