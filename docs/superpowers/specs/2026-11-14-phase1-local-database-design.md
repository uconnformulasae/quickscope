# Phase 1 — QuickScope local database — design

Nov 14, 2026 · Phase 1 of the team archive (see `2026-11-14-cloud-archive-decisions.md`)

## Intent

Replace QuickScope's JSON session index with a real database on the laptop, store session files by content hash, and add editable metadata (car with EV/IC, tags, notes, driver, track, date) with an activity log. Everything sits behind two swappable interfaces so that Phase 2 can run the same backend against Postgres on the building server without rewriting the routes.

Phase 1 ships on its own: it makes the laptop app better (search, tags, safe renames, no duplicate files) and contains no network or server code.

### Why

- The team archive (Phases 2-3) needs the same schema on the laptop and the server. Building it here first, behind interfaces, is the "plug and play" goal.
- The current rename moves a file and then rewrites JSON, with hand-written rollback (`routes/sessions.py` `rename_session`). Hash-keyed storage makes a rename one database update.
- Logger pulls de-duplicate by name and size with `_2`/`_3` suffixes (`aim_connector.pull_target_path`). A content hash is the real identity and is what the archive will use to match laptop and server copies.
- People need tags, notes and the right car on sessions; headers are often wrong or blank.

## Goals

1. SQLite replaces `sessions.json` as the session index.
2. Files live at `blobs/<aa>/<bb>/<sha256>.<ext>`; names live only in the database.
3. An existing library migrates automatically on first launch, losing no session that has a file.
4. Upload and logger pull de-duplicate by SHA-256.
5. Rename and every metadata edit are single database transactions that never touch files.
6. Users can set car (pick or create, EV/IC), tags, notes, driver, track and date; header values are kept untouched.
7. Sessions show "last modified by X, when", and each session has an edit history.
8. The session browser filters by car, EV/IC, driver, track, tags, date range and text.
9. The schema and repository run on both SQLite and Postgres (proved in CI), though only SQLite is wired into the app.

## Non-goals (Phase 1)

- Any network sync, upload queue, archive client, login, or server mode.
- A Postgres adapter in production use (only a CI test target).
- An S3 blob store (the interface allows it; no implementation).
- Event grouping ("FSAE Michigan 2026"); tags cover it.
- One-click revert of an edit (history is shown; restoring is a manual re-edit).
- Changing analysis, charts, live view, or the AiM protocol code beyond where files land.

## Anti-goals (a failure even if it works)

- Any session with a file on disk disappears, or any file is deleted, during migration.
- Opening, analyzing or pulling a session gets noticeably slower.
- A rename or edit can leave the database and files disagreeing.
- The packaged app fails on first launch because migrations or dependencies weren't bundled.
- Laptop-only shortcuts in the schema that Phase 2 would have to undo (SQLite-only SQL in migrations, integer ids that collide across laptops).

## Constraints

- Python FastAPI backend; sync route handlers run in the thread pool (`routes/sessions.py` comment). The database layer is synchronous.
- Runs inside a PyInstaller-frozen backend started by Electron, with the data dir from `QUICKSCOPE_DATA_DIR` (`backend/config.py`). Packaged app runs with `cwd=/`, so every path must be absolute.
- Parsers take a file path, and the AiM DLL may choose the format from the extension, so stored files keep `.xrk` / `.xrz`.
- Windows, macOS and Linux CI (`.github/workflows/ci.yml`).
- Single process, several threads (routes, `aim_pull_indexer` worker, live WS).
- User rule: no git commits unless asked.

## Approaches considered

From the decisions doc: **A. One backend with swappable pieces** (chosen), B. separate archive service, C. hosted service (ruled out by the building-server decision). Within Phase 1 the related choices were:

| Choice | Picked | Rejected and why |
| --- | --- | --- |
| Data access | SQLAlchemy 2.0 Core/ORM + Alembic | Raw `sqlite3`: would need a second implementation for Postgres, which is the drift we're avoiding |
| Primary keys | UUID strings (as today) | Integer autoincrement: laptop ids collide when sessions from several laptops reach the archive |
| Text search | `LIKE` over case-folded columns via the repository | SQLite FTS5: needs a synced virtual table and triggers for a few hundred rows per laptop; Phase 2's Postgres adapter uses `pg_trgm`/`tsvector` behind the same method |
| EV/IC tag | Derived from the session's car, shown as a tag | Stored tag rows: would drift from the car when the car changes |
| Re-upload of a name with different bytes | New session, both kept | Replace (today's behavior): orphans the old file and loses data silently |

## Design

### Data dir layout

```
<DATA_DIR>/
  quickscope.db                 SQLite (WAL mode)
  blobs/ab/cd/<sha256>.xrk      session files, immutable, named by hash
  incoming/                     staging for uploads and pulls before hashing
  quickscope.lock               held by the running backend
  sessions.json                 the old index, left untouched by migration
  sessions/                     old files, left untouched (blobs are hard links to them)
  settings.json, live_*.json, cache/   unchanged
```

### Interfaces (`backend/storage/`)

**`BlobStore`** — file bytes.
- `put(src: Path, sha256: str, ext: str) -> str` moves a staged file into place and returns its `storage_key` (`blobs/ab/cd/<hash>.<ext>`). If a blob with that key exists, deletes `src` and returns the key.
- `path(key) -> Path` an absolute local path for parsers. (A future S3 store returns a cached local copy.)
- `exists(key)`, `delete(key)`.
- Implementation: `LocalBlobStore(root)`. Moves are `os.replace` on the same filesystem; `incoming/` sits under the data dir to guarantee that.

**`SessionRepository`** — records. All methods are transactional; every mutating method takes an `actor` and writes its `activity_log` row in the same transaction.
- `list(filters) -> list[Session]` — filters: text, car_ids, powertrain, driver, track, tags (all-of), recorded_from/to, sort. Text matches display name, notes, driver, track, car name, case-insensitively.
- `get(id)`, `get_by_hash(sha256)`, `find_by_original(original_name, size_bytes)`.
- `ingest(new_session, actor) -> (Session, created: bool)` — insert, or return the existing row on a hash match.
- `update(id, changes, expected_version, actor) -> Session` — raises `NotFound` / `VersionConflict`; increments `version`, sets `updated_at`/`updated_by`.
- `set_index_result(id, header_fields, derived_fields)` — used by the background indexer; logged as `indexed`, not as a user edit.
- `delete(id, actor) -> storage_key`.
- `cars_list()`, `car_create(name, powertrain, aliases, actor)`, `car_update(...)`.
- `tags_list() -> list[(name, count)]`.
- `history(session_id)`, `activity(limit, before)`.
- Implementation: `SqlSessionRepository(engine)`, the same class for SQLite and Postgres. Dialect-specific bits (case-insensitive matching) live inside it.

**Wiring:** `storage/__init__.py` builds the engine from `QUICKSCOPE_DATABASE_URL` (default `sqlite:///<DATA_DIR>/quickscope.db`) and a `LocalBlobStore(<DATA_DIR>)`, exposed as module-level getters so tests can swap them. SQLite connections set `journal_mode=WAL`, `foreign_keys=ON`, `busy_timeout=5000`.

`services/session_store.py` is removed; its callers (`routes/sessions.py`, `routes/analysis.py`, `services/aim_pull_indexer.py`, `services/gps_preview.py`, `main.py`) use the repository and blob store. `session_store.migrate_legacy_entries` (Railway cleanup) folds into the migration below.

### Schema (Alembic revision 0001)

Portable types only (`String`, `Text`, `Integer`, `BigInteger`, `DateTime`, `JSON`).

**Two kinds of time.** Bookkeeping times (`created_at`, `updated_at`, `activity_log.at`) are UTC instants (`DateTime(timezone=True)`). **`recorded_at` and `recorded_at_original` are the logger's wall-clock time with no zone** (`DateTime(timezone=False)`), exactly as `parse_recorded_at` produces today ("2026-10-09T20:17:51" means 8:17 pm at the track). They are never converted, the API sends and receives them as naive ISO strings, the date picker edits them as local wall-clock, and the `from`/`to` filter compares wall-clock dates. This keeps every displayed and exported time identical to today.

**`log_files`**

| Column | Type | Notes |
| --- | --- | --- |
| `id` | string(36) PK | UUID4; existing ids carried over in migration so the UI's saved view state still matches |
| `content_hash` | string(64) unique not null | hex SHA-256 |
| `storage_key` | text not null | from `BlobStore.put` |
| `format` | string(8) not null | `xrk` / `xrz` |
| `size_bytes` | bigint not null | |
| `original_name` | text not null | filename as uploaded or as the logger named it; never changes |
| `display_name` | text not null | editable; starts as `original_name`; not unique |
| `source` | string(16) not null | `manual_upload` / `aim_device` |
| `index_status` | string(16) null | `pending` / `running` / `ok` / `failed` (pulls) |
| `header` | JSON not null default `{}` | raw header: vehicle, driver, venue, date, time, series, session, comment — never edited |
| `recorded_at_original` | datetime null | from logger session list or header |
| `recorded_at` | datetime null | editable; starts as the original |
| `car_id` | FK `cars.id` null | auto-matched, editable |
| `driver` | text not null default `''` | editable; starts from header |
| `track` | text not null default `''` | editable; starts from header `Venue` |
| `notes` | text not null default `''` | |
| `duration_ms` | integer null | |
| `lap_count` | integer not null default 0 | |
| `channels` | JSON not null default `[]` | `[{name, units, hz}]`; filled at index time; not used in Phase 1 UI |
| `version` | integer not null default 1 | optimistic concurrency |
| `created_at`, `updated_at` | datetime not null | |
| `updated_by` | text null | actor of last user edit |

Indexes: `recorded_at DESC`, `(car_id, recorded_at DESC)`, `original_name`.

**`cars`** — `id` UUID PK, `name` text (unique case-insensitively, via a `name_key` lowercase column with a unique index), `powertrain` `EV`/`IC` not null, `aliases` JSON list of header strings, `created_at`, `created_by`.

**`tags`** — `id` UUID PK, `name`, `name_key` unique (lowercase, trimmed). **`log_file_tags`** — `(log_file_id, tag_id)` PK, cascade on session delete. Tags with zero uses are hidden from suggestions but not deleted. The names `EV` and `IC` are reserved and rejected as user tags.

**`activity_log`** — `id` bigint autoincrement PK, `at` datetime, `actor` text, `action` (`ingested`, `indexed`, `renamed`, `edited`, `deleted`, `car_created`, `car_edited`, `migrated`), `log_file_id` string null (no FK, so rows survive deletion), `subject_name` text (display name at the time), `changes` JSON `{field: [old, new]}`. Index on `(log_file_id, at)` and `at`.

### Actor

Phase 1 has no login. The actor is `"<os user>@<hostname>"` (`getpass.getuser()`, `socket.gethostname()`), computed once at startup. Phase 3 replaces it with the signed-in user; history written before that keeps the laptop identity.

### Car matching and EV/IC

- On ingest and index, the header `Vehicle` string is matched case-insensitively against each car's `name` and `aliases`. One match sets `car_id`; zero or several leave it null.
- A null car shows the header text as an unassigned hint ("CT16 — pick a car").
- The car picker lists cars and offers "New car…" (name, EV or IC). Creating a car from a session that has a header vehicle adds that string to the new car's aliases, so later sessions from the same car match automatically.
- Editing a car's aliases does **not** re-match existing sessions (no silent changes); it applies to future ingests. *(Builder may add an explicit "apply to unassigned sessions" action if cheap.)*
- The `EV`/`IC` chip comes from `cars.powertrain` and is shown alongside tags in the UI and API (`powertrain` field); the powertrain filter joins on `cars`.
- No cars are seeded; the first person to pick creates them.

### Ingest flows

Hashing is streaming SHA-256 while the bytes are written (uploads) or a single read after download (pulls); both run in a worker thread.

**Upload (`POST /api/upload`)**
1. Stream to `incoming/<uuid>-<name>` (keeping the extension), hashing as it writes; size limit unchanged.
2. Hash already known: delete the staged file; activate the existing session (parse from cache or blob) and return it as today, with `sessionId` of the existing row. No duplicate, no replacement.
3. New hash: parse the staged file (reject non-XRK as today), `BlobStore.put`, `repository.ingest`, activate, warm GPS preview.
4. Same name, different bytes: a new session. The UI shows both; names need not be unique.
5. A parse failure deletes the staged file; nothing is written to the database.

**Logger pull (`POST /api/aim/pull`)**
1. Before downloading each file, `find_by_original(filename, expected_size)`: a match means it's already here; skip the download and report it as today (replaces `pull_target_path`/`reuse_local_file`). With no device size, match on name only (today's behavior).
2. Download into `incoming/` (the hub's `dest_dir_for` callback returns `incoming/`; `pull_target_path` is reduced to a unique staging name).
3. On file done: check size, hash, then hash known → delete staged file and point the result at the existing session; hash new → `put` + `ingest` with `index_status="pending"` and the device date as `recorded_at_original`, then queue the indexer as today.
4. `aim_pull_indexer.index_one` calls `set_index_result` (header, driver, track, car match, duration, laps, channels, recorded date per `resolve_aim_recorded_at`), following the per-field rule under "Filling header data later".
5. `GET /api/aim/sessions` `already_downloaded` uses `find_by_original` with the device size instead of the filename set.

### Rename, edit, delete

- **`PATCH /api/sessions/{id}`** (new): body any of `display_name`, `car_id`, `driver`, `track`, `notes`, `recorded_at`, `tags` (full list); header `If-Match: "<version>"` required. Responses: `200` updated session, `404`, `409` with the current session in the body, `422` invalid value (`display_name` passes `sanitize_filename`-equivalent cleaning and the existing length limit; extension is not part of `display_name`).
- **`POST /api/sessions/{id}/rename`** stays as a thin wrapper (no `If-Match`, uses the current version) so the existing UI keeps working until the new modal lands.
- No file moves. `session_cache.rename` keeps the in-memory label right; `rebind_file` and GPS-preview eviction on rename go away because blob paths never change.
- **Delete** removes the row (tags cascade), then the blob; logs `deleted` with the name. If the blob delete fails the row is still gone and the orphan is logged (an orphan file is harmless; a row without a file is not).

### API shape and compatibility

`GET /api/sessions` keeps returning today's `LocalSession` fields so existing components work, mapped from the new columns:

| Existing field | Source |
| --- | --- |
| `filename` | `display_name` + `.` + `format` |
| `aim_session_id` | `display_name` |
| `local_path` | `BlobStore.path(storage_key)` |
| `track_name`, `driver_name` | `track`, `driver` |
| `vehicle_name` | car name, else header vehicle |
| `recorded_at`, `duration_s`, `lap_count`, `source`, `index_status`, `created_at`, `updated_at` | as named |

New fields: `version`, `content_hash`, `original_name`, `car` (`{id, name, powertrain}` or null), `powertrain`, `tags`, `notes`, `updated_by`, `header`, `recorded_at_original`.

`GET /api/sessions` gains query filters (`q`, `car`, `powertrain`, `driver`, `track`, `tag` repeated, `from`, `to`). New: `GET/POST /api/cars`, `PATCH /api/cars/{id}`, `GET /api/tags`, `GET /api/sessions/{id}/history`, `GET /api/activity`.

Session load (`/load`) and the export download name use the stored `recorded_at` for every session, not just AiM pulls (`apply_stored_recorded_at`), so an edited date shows in the header and exports.

### Migration of an existing library

**Non-destructive by construction.** The old `sessions.json` and every file in `sessions/` are left exactly where they are. Blobs are created as **hard links** to the old files (`os.link`; same filesystem, no extra disk space), falling back to a copy where hard links aren't supported. An older QuickScope build pointed at the same data dir still opens the pre-migration library (without later edits), so rolling back a release needs no downgrade step. Removing the old `sessions/` directory is a later, explicit cleanup (not in Phase 1).

**Runs in the background, not before the server answers.** Electron waits at most 30 s for `/api/health` (`electron/main.cjs` `waitForBackend`), and a library can be several GB. So `lifespan` runs `alembic upgrade head` (fast, programmatic, bundled scripts) and then starts the import on a worker thread. While it runs:
- `/api/health` answers as usual;
- `GET /api/sessions` returns the sessions imported so far plus a `library_status: {state: "migrating", done, total}` field (`"ready"` otherwise); the session browser shows "Updating your library… 12 / 46";
- uploads and pulls work (they go through the normal ingest path).

**Algorithm**, when `log_files` has no `migrated` activity row and `sessions.json` exists:

1. For each entry, oldest `created_at` first, resolve its file (`resolve_session_path` logic, including the canonical `sessions/` fallback).
   - No file: skip and log (the old Railway "remote only" ghosts).
   - File present: hash it, link it into its blob path, insert a row with the entry's `id`, `filename` → `original_name`, stem → `display_name`, `recorded_at` (as both `recorded_at_original` and `recorded_at`), driver, track, header vehicle string, `source` (`railway` → `manual_upload`), `index_status`, `created_at`. One transaction per entry.
2. **Identical bytes** (a second entry, or a stray file, whose hash already has a row): the two are the same session, so they become **one row**. The earliest-created entry wins its id and fields; any field empty on the winner is filled from the duplicate. The duplicate's id is recorded in a small **`session_id_aliases`** table (`alias_id` → `log_file_id`), and every `/api/sessions/{id}...` route resolves aliases, so the client's saved view state and any open window keep working. The duplicate file is untouched on disk (non-destructive rule above). The merge is logged in the activity log with both names.
3. Files in `sessions/` that no entry referenced are imported too (as `manual_upload`, name from filename) — today a user can drop files there by hand.
4. Write one `migrated` activity row with counts (imported, merged, skipped). This row is the "done" marker; a crash midway resumes on next launch because entries whose id or hash already exists are skipped and an existing blob link is reused.

`BlobStore.put` (which moves and deletes `src`) is not used by migration; migration uses a separate `link_or_copy(src, sha256, ext)`.

### Filling header data later (backfill and indexing)

Migrated sessions have no parsed header, and pulled sessions are indexed after download. Both go through `set_index_result`, which uses a **per-field rule**: it always updates `header`, `channels`, `duration_ms`, `lap_count`; it fills an editable field (`driver`, `track`, `car_id`, `recorded_at`, `recorded_at_original`) **only if that field is currently empty**. It never overwrites a value, whether it came from the user, from migration, or from the logger's session list. So a migrated AiM pull keeps its logger-clock date, and editing notes on a pending pull doesn't stop driver/track/car being filled.

Migrated sessions get backfilled lazily: the first `/load` of a session whose `header` is empty calls `set_index_result` from the parse it already does. *(Builder may instead queue all migrated sessions through the background indexer at low priority; either is fine.)*

### Frontend

- **Session Info modal** (`SessionInfoModal.tsx`): edit name, car (picker with "New car…" and the EV/IC choice), tags (chips with autocomplete from `/api/tags`), notes (multi-line), driver, track, date/time. Header values shown read-only beneath ("From file: …") when they differ. Save sends one `PATCH` with `If-Match`; a `409` reloads the session and shows "Changed elsewhere — review and save again". A **History** section lists that session's activity (who, when, field, old → new).
- **Session browser** (`SessionBrowser.tsx`): filter bar with car, EV/IC, tags, driver, track, date range, plus the existing text box (now also matching notes). EV/IC and tag chips on each row; "last modified by X · 2h ago" on hover or in the row's secondary line. Inline rename uses `PATCH`. Grouping and sort stay as they are.
- `client/src/lib/api.ts`: types and functions for the new endpoints; `LocalSession` gains the new fields as optional so existing tests keep compiling.

### One process per database

SQLite here assumes one backend process per data dir. `docker-compose.yml` bind-mounts `./backend/data`, the same dir host dev runs use, and SQLite's WAL mode is unreliable over Docker Desktop bind mounts. So:
- Docker Compose gets its own data dir, `./backend/data-docker` (documented in the README); it migrates from whatever `sessions.json` is placed there.
- On startup the backend takes an exclusive lock file `<DATA_DIR>/quickscope.lock`; a second backend on the same data dir exits with a clear error instead of sharing the database.

### Packaging and dependencies

- `requirements.txt`: `sqlalchemy>=2.0`, `alembic>=1.13`.
- `quickscope-backend.spec`: `collect_submodules("sqlalchemy.dialects.sqlite")`, Alembic's package data, and the project's `migrations/` directory as data; Alembic is run programmatically from the bundled path (no `alembic.ini` lookup relative to `cwd`).
- Docker image unchanged apart from requirements.

### Testing

- `tests/conftest.py` points `QUICKSCOPE_DATABASE_URL` at a temp SQLite file and the blob store at a temp dir (replacing the `session_store` monkeypatches). Existing route and pull tests are adapted, not deleted; tests that assert old behaviors that this design changes on purpose (re-upload replaces, `_2` suffix, rename moves file) are rewritten to the new behavior.
- New: repository contract tests (filters, version conflict, activity row in same transaction, rollback leaves no activity row), migration tests (normal library, missing files, duplicate hashes merged with alias resolving, case-variant names, interrupted migration resumed, stray files in `sessions/`, old files and `sessions.json` unchanged afterwards, hard-link fallback to copy), ingest dedupe for upload and pull, car alias matching, per-field backfill never overwriting, second backend refused by the lock.
- CI: a job runs Alembic `upgrade head` and the repository contract tests against a Postgres service container, proving portability. The rest of the suite stays on SQLite.
- Packaging smoke: the existing e2e process test (`tests/test_e2e_process.py`) starts the backend against an old-style data dir and checks it migrates and serves sessions.

## Decided with the user

- Approach A; Phase 1 first, laptop only.
- Tags, notes, date and car are editable; anyone can create a car; each car is EV or IC and sessions are tagged accordingly.
- An activity log with "last modified by".
- Renames never move files; dedupe by content hash.

## Builder's calls (made in this design, open to change)

- UUID primary keys; existing ids preserved.
- `LIKE` search in Phase 1 instead of FTS5.
- EV/IC derived from the car, not stored as tags; `EV`/`IC` reserved tag names.
- Re-upload or re-pull of the same name with different bytes keeps both sessions.
- Actor = `user@hostname` until Phase 3.
- Alias edits don't re-match existing sessions.
- Indexing and backfill only fill empty fields; they never overwrite a value.
- Delete removes the blob too; orphaned blobs on failure are tolerated.
- Lazy header backfill for migrated sessions.
- Migration is non-destructive: hard links (copy fallback), `sessions.json` and `sessions/` left in place, so an older build still works on the same data dir.
- Migration runs in the background with a progress state, so the 30 s Electron startup wait is never hit.
- Byte-identical duplicates merge into one session (earliest wins); the other id becomes an alias that still resolves.
- `recorded_at` is the logger's wall-clock time with no zone, as today.
- Docker gets its own data dir; a lock file stops two backends sharing one database.

## Left to the builder

- Module layout inside `backend/storage/` and whether to use ORM models or Core tables.
- Exact UI layout of the filter bar and the history list, within existing style rules (`AGENT.md`: Tailwind, lucide icons, `Modal.tsx`).
- How `aim_primary_hub.download_sessions` and `aim_live` are adjusted to write into `incoming/`, as long as the behavior above holds.
