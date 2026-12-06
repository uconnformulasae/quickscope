# Cloud session archive — decisions and options

Nov 14, 2026 · status: **brainstorming, approach not yet chosen**

Builds on *Race Studio 3 log archive — design* (Sep 29, 2026). This file records what has been decided since, what changed from that design, and the options still open. Items marked *(proposal)* were filled in during the discussion and accepted without objection; they can still be changed.

## Why

QuickScope stores sessions in `backend/data/sessions.json` plus raw files in `backend/data/sessions/`, on one laptop. The Railway sync to Data-Development was removed on Oct 6 (`5370a92`), so there is no shared team archive. The goal is a private team archive server, running on a computer in the team's building, that the team can upload to, browse, search and download from, without changing how anyone pulls or analyzes sessions at the track. The backend should be "plug and play": the same code runs against different storage depending on where it is deployed.

"Cloud" and "team archive" below both mean this server in the building.

## Findings from the codebase

| Finding | Effect on the Sep 29 design |
| --- | --- |
| `.xrk` parsing already works cross-platform (libxrk; AiM DLL on Windows). `state.extract_session_info` already gets the recorded date, duration, channels and lap count. | The design's top risk and first build step are resolved. |
| QuickScope is already the "downloader": it pulls from the logger over WiFi (`aim_connector`, `aim_primary_hub`). | The separate `apps/downloader` + `apps/api` monorepo split does not match reality. |
| All session persistence goes through `services/session_store.py` (~8 functions). | This is the natural seam for a swappable store. |
| A rename moves the file on disk, then rewrites the JSON, with hand-written rollback (`routes/sessions.py` `rename_session`). | This is exactly the two-system rename the design warns against. |
| A packaged Electron app can't reasonably include a Postgres server. | Laptops need an embedded store (SQLite); Postgres belongs in the cloud. |
| Pulling from the logger means joining its own WiFi (`10.0.0.1`), usually with no internet. | The cloud can never reach the logger. Files always land on a laptop first and go to the cloud later. |
| A background parse queue already exists for pulled files (`services/aim_pull_indexer.py`). | The upload queue can follow the same pattern. |

## Decisions

### Deployment

- **Archive server:** a computer in the team's building. It runs the QuickScope backend in archive mode, Postgres, and the file store, all in Docker. *(Changed Nov 14 from AWS EC2.)*
- **Laptops** keep working fully offline with a local library. The archive is an addition, not a replacement.
- **Remote access: Tailscale.** The server and every team laptop join one private team network (a "tailnet"). Nothing is opened to the internet, and it works through the university firewall, from home or from the track once a laptop has internet.
  - The server gets a stable private name (for example `quickscope-archive.<tailnet>.ts.net`); laptops point at that in Settings.
  - HTTPS comes from `tailscale serve`, which issues and renews the certificate itself, so no separate reverse proxy is needed. *(proposal)*
  - Access rules in the Tailscale admin console allow team members to reach only the archive port on the server. *(proposal)*
  - A laptop that is not signed in to Tailscale sees the archive as offline; uploads stay queued.

### Getting sessions into the cloud

- **"Upload to cloud" button** on each session in the session browser, with multi-select.
- **Auto-upload setting** (on/off). When on, every pulled or uploaded session is queued for upload automatically.
- **Analysis never waits on the cloud.** The session opens from the local copy immediately; the upload happens in the background.
- **The upload queue is saved to disk.** It survives app restarts and retries with backoff, so uploads made at the track go out once the laptop has internet.
- **Low impact:** one upload at a time, paused while a logger pull is running.
- **Status badge per session:** local only, queued, uploading, in cloud, or failed (with retry).
- **Dedupe by content hash (SHA-256).** Uploading a file the cloud already has finishes instantly with no duplicate, even when two laptops pulled the same session.

### Browsing and downloading

- **Team Archive tab** in the session browser, next to local sessions. Lists everything in the cloud, with search and filters.
- **Download** a session into the local library; after that it is a normal local session.
- A session already on the laptop is marked "on this laptop", matched by hash, so it is recognized even after a rename.
- With no internet the tab shows an offline state; local sessions keep working.

### Renames and edits

- **Renames and metadata edits sync to the cloud, but only after a prompt:** "Also update the team archive?" with Yes, No and "remember my choice". Saying No leaves the laptop and cloud values different.
- **Version conflicts:** each cloud record has a `version`, checked with `If-Match`. If someone else changed it first, the user is asked to keep their version or use theirs instead of silently overwriting. *(proposal)*
- **Cloud to laptop:** another person's edit never changes a laptop copy on its own. A downloaded session whose cloud name changed shows a "renamed in archive to X, use it?" hint. *(proposal)*
- **A rename no longer moves a file**, locally or in the cloud. Files are stored by hash; a rename is a single database update. This removes the current rollback code. *(proposal)*
- **Deletes:** deleting on a laptop removes only the local copy. Deleting from the cloud is a separate, deliberate action. *(proposal)*

### Metadata per session

| Field | Source | Editable | Notes |
| --- | --- | --- | --- |
| Name | Filename on first ingest | yes | No uniqueness constraint |
| Car | Header `Vehicle`, matched through aliases | yes | Chosen from the team car list; **anyone can add a new car** from the picker |
| Powertrain | From the car | via the car | Each car is EV or IC; sessions are **auto-tagged `EV` or `IC`** |
| Date | Logger session list, then header | yes | Original value always kept |
| Tags | User | yes | Free-form, with suggestions from tags already in use; multi-tag filter |
| Notes | User | yes | Free text, searchable |
| Driver | Header | yes | *(proposal)* |
| Track | Header `Venue` | yes | *(proposal)* |

- Original header values are never overwritten.
- **No separate "event" grouping for now** (for example "FSAE Michigan 2026"); a tag covers it. *(proposal)*
- **Search:** filter by car, powertrain, driver, track, tags and date range, plus text search across name and notes.

### Activity log

- Every session shows **last modified by whom, and when**.
- An **Activity feed** in the archive records uploads, renames, edits, downloads and deletes: who, what, when, old and new value.
- Edit history makes a bad change reversible.

### Access

- **Private.** Nothing in the archive is reachable without signing in, including file downloads, which are streamed through the backend.
- **Individual accounts created by an admin**, with no public sign-up. *(proposal — confirm it is not one shared team login; individual accounts are what make the activity log meaningful.)*
- Laptops sign in once in Settings and keep a token. When the token expires, uploads stay queued until the user signs in again.
- Login sits behind its own interface so it can later be swapped for school SSO or AWS Cognito. *(proposal)*
- HTTPS only, via `tailscale serve`. The laptop build keeps `origins.LocalOnlyMiddleware`; the archive build relies on Tailscale plus login instead. *(proposal)*
- Two layers: Tailscale decides who can reach the server at all; QuickScope login decides who did what, and feeds the activity log.

## Approaches (open: pick one)

### A. One backend with swappable pieces — recommended

The same FastAPI backend runs on laptops and on the archive server. A setting such as `QUICKSCOPE_MODE=archive` chooses the adapters:

| Piece | Laptop | Archive server |
| --- | --- | --- |
| Session records | SQLite | Postgres |
| Files | Local disk, hash-keyed | Local disk, hash-keyed (S3 adapter available if the archive ever moves to the cloud) |
| Login | Off | On |
| Search | SQLite FTS5 | Postgres `pg_trgm` + `tsvector` |

Because files and records sit behind interfaces, moving the archive to EC2 + S3 later is a config change, not a rewrite.

One set of table definitions and migrations (SQLAlchemy 2.0 + Alembic) serves both databases. The cloud re-reads every upload with the same libxrk code rather than trusting what the laptop sends. The laptop gains an upload queue and an archive client.

- **Pros:** one codebase and schema, so nothing drifts; the plug-and-play goal directly.
- **Cons:** the backend gains a cloud mode; tests must run against both SQLite and Postgres.

### B. Separate cloud service in this repo

An `apps/archive-api` service, closer to the Sep 29 layout, with the laptop backend talking to it through a shared OpenAPI definition.

- **Pros:** a smaller, cleaner cloud deployment.
- **Cons:** two codebases, two schemas, and two copies of the parsing code. This is the drift the Sep 29 design warns about.

### C. Hosted service (for example Supabase)

Postgres, login and file storage from one provider, with the laptop calling it directly.

- **Pros:** fastest to stand up.
- **Cons:** runs on someone else's servers, not the building machine, so it no longer fits the self-hosted decision; dedupe and version rules end up as database rules on another platform; the same kind of dependency the team just moved off with Railway. **Effectively ruled out by the Nov 14 move to a building server.**

## Infrastructure (building server)

With the server in the building, the Sep 29 hardware and backup sections apply again.

| Piece | Recommendation | Why |
| --- | --- | --- |
| Machine | Any 4-core x86-64 from the last decade, 16 GB RAM | Only real load is hashing and parsing on ingest |
| System + database disk | SSD / NVMe, 250-500 GB | Keeps search instant |
| File disk | 2 × 4 TB HDD, mirrored (ZFS or btrfs, `compression=zstd`) | One drive is a single point of failure; checksums catch bitrot |
| Software | Docker Compose: QuickScope backend (archive mode) and Postgres; Tailscale on the host with `tailscale serve` for HTTPS | One `docker compose up` to run or rebuild |
| Power | UPS (~$80) | An unclean shutdown mid-write is the most likely way to lose data |
| File backup | `restic` to off-site storage, hourly | Protects against fire, theft, accidental delete |
| Database backup | Nightly `pg_dump` + WAL archiving, also sent off-site | Restore to any point |
| Off-site target | Backblaze B2 (~$7/TB-month) or S3 | B2 is cheapest with instant restore; S3 if the team already has AWS |
| Restore drill | Quarterly: restore a dump to a scratch container, check a random file's hash against the database | An untested backup is a guess |

Building-specific risks to plan for: the machine is reachable only while it is powered on and online (set BIOS to power on after an outage; Tailscale handles changing IP addresses); the server's Tailscale key should have expiry disabled so it never silently drops off the tailnet; every team member needs Tailscale installed and signed in; and someone needs to own OS and security updates.

## Changes from the Sep 29 design

- **Kept:** content-hash storage keys; `display_name` / `original_name` / `storage_key` split; dedupe on `content_hash`; optimistic concurrency with `version` + `If-Match`; audit rows in the same transaction; no uniqueness on names; keyset pagination; trigram and full-text search; JSONB channel list; never storing file bytes in the database.
- **Kept (Nov 14):** self-hosted single machine, mirrored file drives, UPS, restic + off-site backup, restore drills.
- **Changed:** SQLite on laptops alongside Postgres on the archive server; no separate downloader app; the `.xrk` parsing risk is resolved; files and records behind interfaces so a later move to the cloud is a config change.
- **Added:** background upload queue, prompted rename/edit sync, Team Archive browse/download, editable car with EV/IC, activity log, login, Tailscale for private remote access and HTTPS.
- **Dropped:** the separate `sessions` (event) table for now.

## Implementation phases

Assumes approach A. Each phase ships on its own and leaves the app working. Phase 1 touches only the laptop app and needs no server.

### Phase 1 — QuickScope local database (laptop only)

Replace `sessions.json` with SQLite behind swappable interfaces, and add the new metadata. No network code.

1. **Storage interfaces.** A `SessionRepository` (records) and a `BlobStore` (file bytes) interface. Today's `services/session_store.py` functions become calls on the repository, so routes change little.
2. **Schema and migrations.** SQLAlchemy 2.0 models + Alembic migrations, written to run on both SQLite and Postgres from day one. Tables: `log_files` (from the Sep 29 schema), `cars` (name, powertrain EV/IC, header aliases), `tags` / `log_file_tags`, `activity_log`. Original header values stored apart from editable values.
3. **SQLite adapter + local hash-keyed files.** Files stored as `blobs/ab/cd/<sha256>.xrk` under the data dir.
4. **One-time migration on first launch.** Import `sessions.json` into SQLite, hash each file, move it to its hash path, and keep `sessions.json` as a backup. Idempotent; logs what it did.
5. **Rewire ingest.** Upload and logger pull hash the file, dedupe on hash, and insert one row. The `_2`/`_3` suffix logic (`aim_connector.pull_target_path`) is no longer needed: same bytes = same session, different bytes with the same name = a new session.
6. **Rename becomes a single database update.** Delete the move-and-rollback code in `routes/sessions.py`.
7. **Metadata editing in Session Info:** car picker with "add new car" (EV/IC), tags with suggestions, notes, driver, track, date. Sessions auto-tagged `EV`/`IC` from their car.
8. **Local search and filters** in the session browser: car, powertrain, driver, track, tags, date range, text search (SQLite FTS5).
9. **Local activity log** of renames and edits (who = this laptop until login exists in Phase 3), with "last modified" shown on each session.
10. **Packaging.** PyInstaller spec includes SQLAlchemy, Alembic and the migration files; the packaged app runs migrations against its own data dir on launch.

Done when: all current tests pass against the SQLite store; an existing library migrates without losing a session; renames never touch the disk.

### Phase 2 — Archive mode (building server)

The same backend, started with `QUICKSCOPE_MODE=archive`.

1. **Postgres adapter** for `SessionRepository`; `pg_trgm` + `tsvector` search. CI runs the repository tests against both SQLite and Postgres.
2. **Login** behind an auth interface (individual accounts or Tailscale identity — decision 3 below).
3. **Archive API** (`/api/v1/archive/...`): ingest with hash dedupe and server-side re-parse; list/search with keyset pagination; get; download (streamed); PATCH metadata with `version` + `If-Match` (409 on conflict); activity feed; cars and tags.
4. **Audit rows written in the same transaction** as every change.
5. **Deployment:** `docker-compose.archive.yml` (backend + Postgres), `tailscale serve` for HTTPS, a setup guide for the building machine.

Done when: a script can upload, search, rename (with a conflict), and download against a running archive.

### Phase 3 — Laptop ↔ archive

1. **Settings:** archive address, sign in, auto-upload on/off.
2. **Persistent upload queue** (a SQLite table) with backoff, one upload at a time, paused during logger pulls; survives restarts.
3. **"Upload to cloud" button** (single and multi-select) and per-session status badges.
4. **Team Archive tab:** browse, search, filter, download into the local library; "on this laptop" marking by hash; offline state.
5. **Prompted sync** for renames and edits ("Also update the team archive?" + remember choice), conflict prompt on 409, and the "renamed in archive to X" hint.

Done when: pull at the track offline → reconnect → session appears in the archive with no user action (auto-upload on); a rename on one laptop shows on another after confirmation.

### Phase 4 — Operations

1. Build the building server: SSD for OS and Postgres, mirrored HDDs (ZFS/btrfs, zstd), UPS, power-on-after-outage.
2. Backups: `restic` hourly off-site; nightly `pg_dump` + WAL archiving off-site.
3. Restore drill script and the first drill.
4. Backfill: upload every existing laptop library to the archive (dedupe makes this safe to run from every laptop).

## Still to settle

1. ~~How people reach the server from outside the building~~ — **decided: Tailscale.**
2. Which approach: A or B (C no longer fits).
3. Individual accounts or one shared team login. Tailscale adds a third option: use each person's Tailscale identity as their QuickScope login (no separate passwords), if everyone has their own Tailscale account on the team tailnet.
4. Off-site backup target: Backblaze B2 or S3.
5. Migration of existing laptop libraries: import `sessions.json` into SQLite on first launch and move files to hash-keyed names *(proposal)*.
6. Whether a user can delete from the archive, or only an admin.
7. What hardware is actually available for the building server.
