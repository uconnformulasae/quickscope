# QuickScope Remote Session Store: System Design

Dec 2, 2026 · @manthan

## Summary

We will add a small sync server so that every QuickScope install shares one team library of AiM sessions. The desktop app stays local-first. It works offline at the track and syncs when it reaches the internet.

The recommended build is one VM that runs Caddy, a FastAPI sync server, and Postgres. Session files go to Cloudflare R2. Each file is keyed by its SHA-256, and metadata syncs through a revision cursor that the server assigns.

This design changes the first proposal in four ways:

- MinIO, server-side fuzzy search, and resumable uploads are cut from v1. Each one adds work without a need at our scale.
- Session identity, delete semantics, and auth are specified. The first proposal left them open, and the earlier Railway sync had no answer for them either.
- Backups and a pinned, reversible deploy are part of v1.
- Delivery happens in six phases, numbered 0 to 5. Each phase ends in a check that a reviewer can rerun.

## Context

Today each laptop holds its own sessions, and nothing moves between machines except by hand. A run pulled at the track lives only on the laptop that pulled it.

### How sessions are stored now

| Piece | Where | Behavior that matters for sync |
| --- | --- | --- |
| Session index | `sessions.json` under `QUICKSCOPE_DATA_DIR` (`backend/services/session_store.py`) | A JSON list, rewritten atomically on every change. One lock, one user. |
| Session id | `id`, a `uuid4` made by `_new_entry` | Local to one machine. Two laptops that pull the same run create two ids. |
| Duplicate check | `find_by_filename` | Matches by filename, ignoring case. No content hash exists anywhere in the backend. |
| File cache | `data/sessions/<filename>` | Keyed by filename. A pulled file whose name clashes is saved as `_2`, `_3`, and so on. |
| Rename | `POST /api/sessions/{id}/rename` | Renames the file on disk and rewrites `aim_session_id`. |
| Delete | `session_store.delete_session` | Removes the index row. Nothing records that the session was deleted. |
| Startup migration | `migrate_legacy_entries`, called from `backend/main.py` | Deletes the `remote_id` and `sync_status` keys and prunes `remote_only` rows that have no file. |
| Access control | `origins.LocalOnlyMiddleware` | Local only. No users, no tokens. |

### The earlier Railway sync

QuickScope synced with the Data-Development service on Railway from April 2026 (`e2db8a5d`). The design is archived in `docs/archive/planning/superpowers/specs/2026-04-09-data-development-integration-design.md`. It used the same `local_only`, `remote_only`, and `synced` states that the first proposal reuses.

Commit `5370a923` ("cleaned up codebase", 2026-10-06) deleted `railway_client.py` and `sync_service.py`. The commit message gives no reason. The team has since confirmed it. The Railway account expired, the server went away, and the sync went with it. The archived spec also shows three design gaps, and this design closes each one:

- Sessions matched by `aim_session_id` or filename, so identity broke on rename and on name clashes.
- A local delete had no tombstone, so the next sync brought the session back.
- There was no auth, and the server URL was a plain setting.

## Goals and non-goals

### Goals

1. Any team member can see every session the team has recorded, on any install, within a minute of it reaching the server.
2. A session pulled from the logger at the track uploads on its own once the laptop is online. No manual step is needed.
3. A file is downloaded only when someone opens it. The library list stays small and fast.
4. Metadata edits (track, driver, car, notes) reach every install.
5. The server can be lost and rebuilt from backups in under one day by a team member who did not build it.

### Non-goals for v1

- Live telemetry streaming to the server. The live view stays local.
- Server-side parsing, analysis, or a web viewer. The desktop app does all parsing.
- Real-time collaborative editing of notes.
- Public or cross-team sharing.
- Server-side fuzzy search. Every install holds the full metadata set, so search runs locally.

## Requirements

The scale is small, so v1 runs on a single host and needs no queue, cache tier, or search engine.

### Scale assumptions

| Quantity | Value | Basis |
| --- | --- | --- |
| File size | About 32 MB for a full endurance run | Measured: `tests/fixtures/endurance_CT16-EV_Standardized_a_5816.xrk` |
| Largest file accepted | 256 MB | Limit we set, with headroom over the measured file |
| Team members with access | 10 to 30 | Estimate, to be confirmed by the team lead |
| Installs online at once | Under 10 | Estimate |
| New sessions per season | A few hundred | Estimate |
| Stored file volume per season | Under 20 GB | Estimate: a few hundred files at up to 50 MB each |
| Metadata rows | Under 5,000 | Estimate. A full sync fits in one response of a few MB. |

### Functional

- Upload a local session file and its metadata.
- List all team sessions, including deletions, changed since a given point.
- Download one session file on demand.
- Edit session metadata and see other members' edits.
- Delete a session for the whole team, with the right role.
- Remove a downloaded file from one laptop without deleting it for the team.

### Non-functional

- Offline first. Every action that does not need the server works with no network, and queued work survives an app restart.
- Integrity. The server rejects a file whose bytes do not match its SHA-256. The client checks the hash after every download.
- Idempotent. Every client call can be retried after a crash at any point and leaves the same end state.
- Compatible. An installed desktop build that is one season old keeps working against the current server, or is told to update.
- Recoverable. Nightly backups, plus a restore procedure that someone has run. Every hosting account belongs to the team, not to one person.

## Architecture

Each laptop runs a sync loop inside its local backend. The loop talks to one sync server, and session files live in R2. Two parts are new code: the sync loop in `backend/services/` and the sync server in `server/`.

&#91;embedded content: System architecture · 3 zones, 2 new components\]

The local backend makes every server call, so the React UI only reads the local index and never holds a token. Uploads pass through the sync server for the hash check. Downloads skip the server and go straight to R2.

## Data model

A session is one AiM file, and its identity is the SHA-256 of the file's bytes. The same bytes are the same session on every install. The filename and every other field are editable metadata.

The current key is a local `uuid4` plus the filename. That key cannot work across machines: two laptops that pull the same run make two ids, and two different cars can log files with the same name. A content hash solves both cases and also gives deduplication for free.

### Server schema (Postgres)

```sql
create table users (
	id           uuid primary key,
	github_login text unique not null,
	role         text not null check (role in ('member', 'lead')),
	disabled_at  timestamptz
);

create table api_tokens (
	id          uuid primary key,
	user_id     uuid not null references users (id),
	token_hash  bytea unique not null,
	created_at  timestamptz not null default now(),
	expires_at  timestamptz not null,
	revoked_at  timestamptz
);

create table sessions (
	sha256        char(64) primary key,
	size_bytes    bigint not null,
	filename      text not null,
	track_name    text not null default '',
	driver_name   text not null default '',
	vehicle_name  text not null default '',
	recorded_at   timestamptz,
	duration_s    double precision,
	lap_count     integer,
	notes         text not null default '',
	uploaded_by   uuid not null references users (id),
	created_at    timestamptz not null default now(),
	updated_at    timestamptz not null default now(),
	deleted_at    timestamptz,
	rev           bigint not null
);
create index sessions_rev on sessions (rev);

create table rev_counter (value bigint not null);
```

- `rev` is the sync cursor. The server sets it on every insert, update, and delete. The section on the sync protocol explains how it is assigned. The migration that creates rev\_counter also inserts its one row, with value 0.
- A delete sets `deleted_at` and a new `rev`. The row stays, so that every install learns about the delete.
- The file lives in R2 at `blobs/<sha256>`. A `sessions` row exists only after its blob is stored and verified.
- v1 has no JSONB metadata column. When the team needs a new field, a migration adds a typed column. A typed column is validated and easy to search, and adding one is a short Alembic migration.

### Client index changes (`sessions.json`)

The local `id` stays. Routes, `session_cache`, and the frontend all use it, and changing it gains nothing. Each row gets three new keys:

| Key | Type | Meaning |
| --- | --- | --- |
| `sha256` | string | Hash of the file. Computed when a file lands, and backfilled once for existing rows. |
| `remote_rev` | integer or null | The server `rev` this row last matched. Null means that the server has never acknowledged the row. |
| `dirty` | list of field names | Metadata fields edited on this install and not yet pushed. |

The new keys must not reuse `remote_id` or `sync_status`. The startup function `migrate_legacy_entries` deletes those two keys on every launch.

The sync state is derived from these facts. It is never stored, so it cannot disagree with them:

| Has local file | `remote_rev` | Shown as | Next action of the sync loop |
| --- | --- | --- | --- |
| yes | null | Local only | Upload the blob, then create the row |
| yes | set | Synced, or Edited if `dirty` is not empty | Push the fields in `dirty` |
| no | set | On server | Nothing. Download when the user opens the session. |
| no | null | Not possible | The file is gone and the server never had it. The row shows as missing until the user removes it. |

A remote rename updates `filename` and renames the cached file. The rename uses the same `_2` suffix rule that AiM pulls use when names clash.

## Sync protocol

The client pulls changes by server revision and pushes its own work as idempotent calls. The work to do is derived from the index on each pass, so v1 has no separate upload queue to persist or repair.

### API (`/v1`)

| Call | Purpose | On retry |
| --- | --- | --- |
| `GET /v1/meta` | Server version and minimum client version. Also the reachability check, with a 3 s timeout. | Read only |
| `GET /v1/changes?since={rev}&limit=500` | Rows with `rev` greater than `since`, in `rev` order, tombstones included | Read only |
| `PUT /v1/blobs/{sha256}` | Upload file bytes | Returns `200` at once if the blob exists |
| `GET /v1/blobs/{sha256}` | `302` to a presigned R2 URL that is valid for 5 minutes | Read only |
| `PUT /v1/sessions/{sha256}` | Create the row with its first metadata. The blob must exist. | Returns the existing row unchanged |
| `PATCH /v1/sessions/{sha256}` | Set the listed fields | Same fields give the same state |
| `DELETE /v1/sessions/{sha256}` | Soft delete. Allowed for the uploader or a lead. | Returns `200` if already deleted |
| `POST /v1/sessions/{sha256}/restore` | Clear `deleted_at`. Leads only. Refused with 410 once the blob is deleted. | Returns `200` if not deleted |

### How `rev` is assigned

Every write transaction runs `update rev_counter set value = value + 1 returning value` and stores the result in the row's `rev`. The row lock on `rev_counter` makes writers commit in `rev` order. A client that has read up to `rev` N therefore never misses a lower `rev` that commits later.

A plain Postgres sequence does not give that guarantee, because two transactions can take numbers in one order and commit in the other. Serialized writes cost nothing at fewer than 10 concurrent writers. The cursor is not `updated_at`, because laptop clocks drift, and more so after hours on the car's hotspot.

### The sync loop

The loop runs as one background task in the local backend, the same pattern as `aim_pull_indexer`. It starts at app launch, every 60 seconds while the server is reachable, after a logger pull, and after a metadata edit. Only one pass runs at a time.

1. Check `GET /v1/meta`. If the server is unreachable, stop the pass and back off, doubling up to 5 minutes.
2. Pull. Page through `GET /v1/changes` from the stored cursor. Apply each page in one write of `sessions.json`, then save the cursor.
   - A new `sha256` adds a row with no local file.
   - A known `sha256` updates every field that is not in `dirty`.
   - A tombstone removes the row and its cached file.
3. Push uploads. For each row with a file and a null `remote_rev`, run `PUT /v1/blobs`, then `PUT /v1/sessions`, then store the returned `rev`.
4. Push edits. For each row with a non-empty `dirty`, send `PATCH` with those fields. Clear a field from `dirty` only if its local value has not changed since the request was sent.
5. Push deletes. For each row with `pending_delete`, send `DELETE`, then remove the row.

Three rules keep the loop correct:

- The push skips rows whose `index_status` is `pending`. A file pulled from the logger uploads only after `aim_pull_indexer` has filled its fields, so the server never stores the blank values.
- Every local write to a synced field adds that field to `dirty`. This covers the indexer, the rename route, and metadata edits. Applying a server change does not mark anything dirty.
- If `DELETE` returns `403`, the loop clears `pending_delete` and tells the user. The row is not retried.

Each step reads the current index and applies only the difference. A crash at any point leaves rows that the next pass finishes.

### Conflicts

Conflicts resolve per field, and the last write to reach the server wins. A pull never overwrites a field in `dirty`, so an offline edit survives until it is pushed. If two members edit the same field, the later push wins, and the other member sees the change on the next pull. The field most at risk is `notes`. If that becomes a real problem, notes can move to an append-only comments table later.

When two laptops upload the same file, the first `PUT /v1/sessions` creates the row. The second gets the existing row back and adopts it. Its own `dirty` fields then go up as a normal `PATCH`.

### Deletes

| Action | Who | On this install | On the server |
| --- | --- | --- | --- |
| Remove download | Anyone | The file is deleted. The row stays as On server. | Nothing |
| Delete for team | The uploader or a lead | The row gets `pending_delete` until the pass pushes it, then is removed | Soft delete. Other installs remove the row on their next pull. The blob is deleted 30 days later. |
| Restore | A lead | The row comes back on the next pull | `deleted_at` cleared, new `rev` |

A session that was never uploaded is deleted locally as it is today.

## File transfer

Uploads pass through the sync server so that it can verify every hash. Downloads go straight to R2 through a presigned URL.

### Upload

1. The client sends `PUT /v1/blobs/{sha256}` with the file as the request body.
2. If `blobs/<sha256>` already exists in R2, the server returns `200` without reading the body.
3. Otherwise the server streams the body to a temporary file and computes SHA-256 as the bytes arrive.
4. If the hash does not match the path, the server deletes the temporary file and returns `422`.
5. If the hash matches, the server uploads the file to `blobs/<sha256>` and deletes the temporary file.

Caddy and the server both cap the body at 256 MB. A presigned upload would skip the server, and the hash check would then depend on the storage service. Passing uploads through the server keeps the check in our own code, and 32 MB files do not need the bypass.

v1 does not resume uploads. A failed upload starts again from the first byte. At 10 Mbit/s a 32 MB file takes about 26 seconds, so a restart costs little.

### Download

1. The client calls `GET /v1/blobs/{sha256}` and follows the `302` to R2.
2. The client writes to `<filename>.part` and computes the hash while it writes.
3. If the hash matches, the client renames the file into `data/sessions/`. The rename follows the `_2` rule when the name clashes.
4. If the hash does not match, the client deletes the partial file, retries once, and then reports an error.

R2 serves `Range` requests, so an interrupted download can continue from the size of the `.part` file. This is the only resume logic in v1.

### Client hashing

The client computes SHA-256 in one streaming pass at each point where a file lands:

- the manual upload route
- `_PullBatch._register` for files pulled from the logger
- the download step above

A one-time background job backfills `sha256` for existing rows. If two local rows have the same hash, the job keeps the older row, removes the newer row and its file, and writes both filenames to the log.

## Authentication and authorization

Members sign in with GitHub, and membership in the `uconnformulasae` organization grants access. The team already manages that organization, so joining and leaving the team needs no second list of users.

### Sign-in

1. In **Settings**, the user clicks **Sign in**. The local backend starts the GitHub OAuth device flow and shows a short code.
2. The user enters the code at `github.com/login/device`.
3. The local backend sends the GitHub token to `POST /v1/auth/github`.
4. The server calls the GitHub API to read the login and to check organization membership, which needs the `read:org` scope.
5. The server creates or updates the `users` row and returns an API token. The GitHub token is not stored.

Before it trusts a GitHub token, the server calls `POST /applications/{client_id}/token` to confirm that GitHub issued the token to our OAuth app. A token that a member granted to a different app is refused.

The API token is 32 random bytes and expires after 90 days. The server stores only its SHA-256. The local backend keeps the token in the OS credential store through the Python `keyring` package, never in `settings.json`. The frontend never sees the token.

### Roles

| Role | Can do |
| --- | --- |
| `member` | List, download, and upload sessions. Edit any metadata. Delete sessions that the member uploaded. |
| `lead` | Everything a member can do. Delete any session, restore deleted sessions, and change roles. |

v1 has no admin UI. A lead changes roles and disables users with a command on the server, `python -m quickscope_server.admin`.

### Where checks run

- A FastAPI dependency checks the token and role on every `/v1` route except `GET /v1/meta`.
- Caddy terminates TLS and caps the request body. It does not check tokens, so the check lives in one place.
- v1 has no rate limiting. Every write needs a valid token, and the team is small. Stock Caddy has no rate limiter and would need a third-party module, so the cost is not worth it now.
- `origins.LocalOnlyMiddleware` does not change. Sync calls go out from the local backend, and the local API stays local.

When someone leaves the team, a lead disables the user, and every token of that user stops working at once. The 90-day expiry is the backstop when nobody remembers to do that.

## Deployment and operations

The server ships as an image tagged with the git SHA. Deploys are manual, and a rollback is a redeploy of the previous tag. The runbook lives in `server/README.md`, and every procedure in this section has an entry there.

### Code layout

- The server lives in `server/` as the package `quickscope_server`. The folder does not exist yet.
- The server does not import from `backend/`. The PyInstaller build of the desktop app therefore does not grow.
- The sync client lives in `backend/services/sync_client.py` and `backend/services/sync_loop.py`.

### Host and containers

| Service | Image | Notes |
| --- | --- | --- |
| `caddy` | `caddy:2` | TLS from Let's Encrypt, reverse proxy, 256 MB body cap |
| `api` | `ghcr.io/uconnformulasae/quickscope-server:<sha>` | FastAPI on Uvicorn, 2 workers |
| `postgres` | `postgres:17` | Data on a named volume |

The host is one Linux VM with 2 vCPU, 4 GB RAM, and 40 GB of disk. The disk holds Postgres and the temporary files of uploads in progress. Session files live in R2, not on the VM. MinIO appears only in `compose.dev.yml`, for local development and CI. MinIO speaks the same S3 API as R2.

### CI and deploy

A new workflow, `.github/workflows/server.yml`, runs only on changes under `server/`. Path filters keep it and `release.yml` from triggering each other.

1. On a pull request, run lint and tests against Postgres and MinIO service containers.
2. On a push to `main`, build the image, tag it with the git SHA, and push it to GHCR. Never publish `:latest`.
3. To deploy, a lead runs the workflow by hand with an image tag. The workflow connects to the VM over SSH, sets `SERVER_IMAGE_TAG` in `.env`, runs `alembic upgrade head` in a one-off container, and then restarts `api`.
4. To roll back, run the deploy with the previous tag.

Migrations are expand-then-contract. A migration adds columns before any code uses them and drops columns one release after the code stops using them. The previous image therefore always runs against the current schema, and a rollback never needs a down-migration.

### Client compatibility

`GET /v1/meta` returns `min_client_version`. An older client shows "Update QuickScope to keep syncing" and keeps working offline. A breaking API change ships as `/v2`, and `/v1` stays up for one season.

### Backups and cleanup

Cron on the host runs two jobs:

- Every night at 03:00, `pg_dump` in custom format writes to a separate bucket, `quickscope-backups`. The bucket keeps dumps for 30 days.
- Every day, `python -m quickscope_server.gc` deletes blobs whose session was deleted more than 30 days ago. The same job deletes blobs that have had no `sessions` row for more than one day, which happens when an upload stops between its two calls.

Blobs are immutable, and the GC job deletes them only after 30 days. A bad deploy or a mistaken delete therefore cannot lose a file sooner than that.

The restore drill builds a fresh VM, restores the latest dump, points the server at the existing blob bucket, and syncs a client against it. Phase 4 cannot finish until the drill passes, and the team repeats the drill once a semester.

### Secrets and monitoring

- Secrets live in `.env` on the VM, never in the repo. They are the R2 keys, the GitHub OAuth app credentials, and the database password. The R2 keys are scoped to the two buckets.
- An external uptime check calls `GET /v1/meta` every 5 minutes and emails the leads when it fails.
- Container logs use the Docker `json-file` driver with rotation at 10 MB and 5 files.

## Alternatives considered

The recommended option runs the fewest stateful services that the team operates while still keeping the sync rules in Python that we test. Supabase is the runner-up if nobody can own a VM.

| Option | What it is | Decision | Why |
| --- | --- | --- | --- |
| VM with FastAPI and Postgres, files on R2 | This design | Chosen | One stateful service to back up. Session files sit in managed storage. Sync rules live in plain Python with pytest coverage. |
| First proposal | Caddy, FastAPI, Postgres with `pg_trgm`, and MinIO on one host | Rejected | MinIO puts every file on the VM disk, which then needs growth and backups. Server search repeats the local search. Caddy and FastAPI both check tokens. |
| Supabase | Managed Postgres, storage, and auth. The client calls it directly. | Runner-up | Less to operate. But revision ordering, dedupe, and role checks would move into row-level security policies and SQL functions, which are harder to test. Free projects pause when idle, which the off-season would trigger. |
| Shared cloud folder | Point `QUICKSCOPE_DATA_DIR` at a OneDrive or Google Drive folder | Rejected | Several laptops would write `sessions.json` at once, and the drive client makes conflict copies. There is no metadata merge and no access control beyond folder sharing. |
| Revive the Railway sync | Restore `railway_client.py` and `sync_service.py` | Rejected | It has the identity and delete gaps listed under Context. It ended when its hosting account expired, and nothing in its design stops that from happening again. |

## Delivery plan

The work ships in six phases. Each phase ends in a check that a reviewer can rerun, and the next phase starts only after that check passes. No dates are set until the team names an owner.

&#91;embedded content: Delivery plan · 6 phases, each with a gate\]

Every gate is an automated test in CI, except the gates of phases 4 and 5, which are a drill and a test day. Phase 0 changes only the desktop app, so it can ship in a normal release before any server exists.

## Risks and open questions

The largest risk is people, not technology. A server that nobody owns after the current members graduate fails slowly and without notice. That has happened once already, when the Railway account expired and the earlier sync ended.

| Risk | Effect | Mitigation |
| --- | --- | --- |
| No owner after handover | An expired hosting account, failed backups, or a full disk go unnoticed | Register the VM, R2, and the GitHub OAuth app to a shared team address, with two leads as admins and billing on team funds. Add a named owner and backup each season, the runbook, the uptime alert, and the restore drill each semester. |
| A mistaken team delete | A session disappears from every laptop | Only the uploader or a lead can delete. A lead can restore for 30 days. |
| Two members edit the same field | One edit is lost | Per-field last-write-wins limits the loss to one field. Move `notes` to a comments table if this happens in practice. |
| Sync traffic during a logger pull | Failed connection attempts while the laptop is on the car's hotspot | Pause the sync loop while an AiM pull or a live session runs |
| Slow first launch after the update | The `sha256` backfill reads every local file once | Run it in the background. The app stays usable, and sync waits for the backfill. |
| A member without a GitHub account | That member cannot sign in | Open question below |

### Open questions

- [ ] Is every member who needs access in the `uconnformulasae` GitHub organization?
- [ ] Does the organization restrict third-party OAuth apps? If it does, an owner must approve the QuickScope app before the membership check works.
- [ ] Who owns the server this season, and who is the backup?
- [ ] Which shared team address owns the VM, R2, and OAuth app accounts, and what pays for them?
- [ ] Where does the VM run: a university IT VM or a cloud provider?
- [ ] Does R2 pricing fit the estimate of 20 GB per season?
- [ ] Does the team want a second copy of session files outside Cloudflare?
