strat# Team Sync Server Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let every QuickScope install share one team library: a small sync server (FastAPI + Postgres, files in an S3-compatible store) and a sync loop inside each laptop's local backend, with manual upload and two kinds of delete.

**Architecture:** Sessions are identified by the SHA-256 of their bytes. Laptops keep `sessions.json` and `data/sessions/`; each index row gains sync keys and the sync state is derived from them. The server numbers every change with a `rev`; laptops pull changes by `rev` and push their own work as idempotent calls. Uploads pass through the server (hash verified); downloads are a presigned link.

**Tech Stack:** Python 3.12 (laptop backend, FastAPI, httpx, keyring); `server/` package `quickscope_server` (FastAPI, SQLAlchemy 2 + Alembic, psycopg 3, boto3, Postgres 17, MinIO for tests); React + TypeScript for the UI.

**Spec:** `docs/superpowers/specs/2026-12-02-sync-server-design.md` (our decisions) and `docs/superpowers/specs/2026-12-02-sync-server-architecture-source.md` ("the source": schema, protocol, rules). Where they differ, the design doc wins.

## Delivery rules

- **Never `git commit` or push** unless the user asks. Each task ends at a Checkpoint (tests green, tree left uncommitted). Intended PRs: **A = Tasks 1–5** (laptop groundwork), **B = Tasks 6–13** (server), **C = Tasks 14–21** (laptop sync and UI).
- Out of scope: deployment, production compose, Caddy, backups, R2 setup, GitHub app, restore drill, test day.
- Laptop tests: `python -m pytest -m "not dll" -q` stays green after every task. Server tests: `server/.venv/bin/python -m pytest server/tests -q`.

## Global Constraints

- Session identity: lowercase hex SHA-256 of the file bytes, 64 chars. Same bytes = same session on every install.
- API prefix `/v1`. Every route except `GET /v1/meta` and `POST /v1/auth/github` requires `Authorization: Bearer <api token>`.
- Roles: `member` and `admin` only. Admin: delete for team, restore, change roles. Members: list, download, upload, edit any metadata. **Delete for team and restore are admin-only; the uploader has no special right.**
- Largest file accepted: `256 * 1024 * 1024` bytes (server returns 413 above it). Presigned download URL valid 300 s. `GET /v1/changes` default `limit=500`. `GET /v1/meta` timeout 3 s.
- API token: 32 random bytes (urlsafe), expires after 90 days, only its SHA-256 stored (`api_tokens.token_hash`). The GitHub token is never stored.
- GC: blobs of sessions deleted more than 30 days ago; blobs with no `sessions` row for more than 1 day.
- `rev` comes from `update rev_counter set value = value + 1 returning value` inside the write transaction (not a sequence, not `updated_at`).
- Server `recorded_at` is `timestamp without time zone`: wall-clock, never converted. No JSONB column.
- New index keys on laptops: `sha256`, `remote_rev`, `dirty`, `upload_requested`, `pending_delete`, `notes`. **Never reuse `remote_id` or `sync_status`** (`migrate_legacy_entries` deletes them every launch).
- Synced metadata fields (same names on laptop and server): `filename, track_name, driver_name, vehicle_name, recorded_at, duration_s, lap_count, notes`.
- Sync is off until `sync_server_url` is set in Settings and the user is signed in; there is no default URL. The local API stays local (`origins.LocalOnlyMiddleware` unchanged); the frontend never sees a token.
- Sync loop: starts at launch, every 60 s while reachable, after a logger pull and after a metadata edit; one pass at a time; backoff doubles up to 300 s; paused during an AiM pull or live session; waits for the sha256 backfill; skips rows with `index_status == "pending"`.
- Team delete never touches any laptop's local file. Remove-from-laptop deletes only the local file.
- `AGENT.md` UI rules apply (Tailwind, lucide icons, `Modal.tsx`).

## Review Focus

Inputs the source implies but its test list doesn't pin; each gets a test in the owning task.

1. **Re-upload of different bytes under a synced row's name**: the row's `sha256` would no longer match the server row; sync keys must reset so edits never PATCH the wrong server session. → Task 3.
2. **`/v1/changes` page boundary**: exactly `limit` rows, then zero; the cursor must advance per page and survive an empty page and a tombstone for a row never seen. → Tasks 11, 16.
3. **Edit while a push is in flight**: the field stays in `dirty` if its local value changed after the request was sent. → Task 16.
4. **Token expired/revoked mid-pass (401)**: stop the pass, mark signed-out, keep queued work, never loop on retries. → Task 16.
5. **Corrupt or interrupted download**: `.part` hash mismatch deleted and retried once then an error; an existing `.part` resumes with `Range`; a name clash uses the `_2` rule. → Task 17.

---

## File Structure

```
server/pyproject.toml, server/README.md, server/compose.dev.yml
server/quickscope_server/{__init__,config,db,models,tokens,github,auth,blobs,sessions_api,app,gc,admin}.py
server/quickscope_server/migrations/{env.py,versions/0001_initial.py}
server/tests/{conftest.py,test_*.py}
backend/services/{file_hash,sync_index,sha_backfill,token_store,sync_state,sync_client,sync_files,sync_loop}.py
backend/routes/sync.py
tests/test_sync_*.py, tests/test_sha_*.py, tests/fake_sync_server.py (none: integration uses the real server)
client/src/lib/api.ts (+ tests), client/src/components/{SettingsDialog,SessionBrowser,SessionInfoModal}.tsx, client/src/components/settings/TeamSyncSettings.tsx
.github/workflows/server.yml
```

---

# Phase 0 — Laptop groundwork (PR A, no network)

### Task 1: Streaming SHA-256 helper

**Files:** Create `backend/services/file_hash.py`; Test `tests/test_file_hash.py`

**Interfaces:**
- Produces: `sha256_file(path: Path, chunk_size: int = 1 << 20) -> str` (lowercase hex); `class StreamHasher` with `update(chunk: bytes) -> None` and `hexdigest() -> str`.

- [ ] **Step 1: Tests:** `test_sha256_file_matches_hashlib` (multi-chunk file, chunk_size=7), `test_empty_file_hash` (`e3b0c442…b855`), `test_stream_hasher_matches_one_shot`, `test_missing_file_raises_filenotfound`.
- [ ] **Step 2:** `python -m pytest tests/test_file_hash.py -q` → FAIL (module missing). **Step 3:** implement with `hashlib.sha256` and chunked reads. **Step 4:** PASS. **Step 5: Checkpoint.**

### Task 2: Sync keys on index rows, derived state, dirty tracking

**Files:** Modify `backend/services/session_store.py` (`_new_entry`, `update_session`, add helpers); Create `backend/services/sync_index.py`; Test `tests/test_sync_index.py`, extend `tests/test_stores.py`

**Interfaces:**
- Produces in `session_store`: `SYNCED_FIELDS: tuple[str, ...]` (the eight names above); `update_session(session_id: str, *, from_server: bool = False, **fields) -> Optional[dict]` — unless `from_server`, any `SYNCED_FIELDS` value that actually changes is appended (once) to `entry["dirty"]`; `ensure_sync_keys(entry: dict) -> dict` fills missing keys (`sha256=None, remote_rev=None, dirty=[], upload_requested=False, pending_delete=False, notes=""`) and is applied by `_new_entry` and by `list_sessions`/`get_session`.
- Produces in `sync_index`: `derive_sync_state(entry: dict, has_file: bool) -> str` returning one of `"local_only" | "queued" | "synced" | "edited" | "on_server" | "missing" | "deleting"`.

- [ ] **Step 1: Tests (sync_index):** table test of `derive_sync_state` — file+`remote_rev` None+not requested → `local_only`; requested → `queued`; file+rev → `synced`; file+rev+`dirty` → `edited`; no file+rev → `on_server`; no file+rev None → `missing`; `pending_delete` True → `deleting` (wins over all).
- [ ] **Step 2: Tests (store):** `test_new_entries_have_sync_keys_with_defaults`, `test_old_entries_gain_keys_on_read` (index written without them), `test_update_marks_changed_synced_field_dirty_once`, `test_update_same_value_is_not_dirty`, `test_update_non_synced_field_not_dirty` (`index_status`), `test_from_server_update_never_marks_dirty`, `test_migrate_legacy_entries_keeps_new_keys_and_still_drops_remote_id_and_sync_status`.
- [ ] **Step 3:** run → FAIL. **Step 4:** implement (compare old vs new inside the existing lock; keep `dirty` order stable). **Step 5:** PASS; run the full laptop suite (existing store tests must pass). **Step 6: Checkpoint.**

### Task 3: Hash at every point a file lands; metadata edit route

**Files:** Modify `backend/routes/analysis.py` (`_save_upload`, upload route), `backend/routes/sessions.py` (`_PullBatch._register`, rename route, new `PATCH /api/sessions/{id}/metadata`, `GET /api/sessions` adds `sync_state`), `backend/services/aim_pull_indexer.py` (no logic change; verify it goes through `update_session`); Test `tests/test_sync_hashing.py`, `tests/test_session_metadata_route.py`

**Interfaces:**
- Consumes: `sha256_file`, `StreamHasher`, `update_session`, `derive_sync_state`.
- Produces: every session row has `sha256` once its file has landed; `GET /api/sessions` rows include `sync_state: str` (via `derive_sync_state(entry, has_file=resolve_session_path(entry) is not None)`); `PATCH /api/sessions/{id}/metadata` body (all optional, extra keys 422): `track_name, driver_name, vehicle_name, notes: str; recorded_at: str | null` (naive ISO). Returns the updated row; 404 unknown id; values cleaned with `sanitize.clean_text` (max 200, notes 10_000).
- Rule: if an upload or pull lands bytes whose hash differs from an existing row's non-null `sha256`, that row's `remote_rev`, `dirty`, `upload_requested` are reset to `None, [], False` (it is now a different session).

- [ ] **Step 1: Tests (hashing):** `test_upload_records_sha256`, `test_pull_records_sha256` (FakePullHub path), `test_reupload_of_different_bytes_resets_sync_keys` (**Review Focus 1**: seed a row with `sha256=A, remote_rev=7, dirty=["notes"], upload_requested=True`, re-upload other bytes under the same name → `sha256=B`, `remote_rev None`, `dirty []`, `upload_requested False`), `test_reupload_of_same_bytes_keeps_sync_keys`, `test_indexer_writes_mark_dirty` (pulled+indexed row with `remote_rev` set gets `driver_name` etc. in `dirty`), `test_rename_marks_filename_dirty`, `test_list_includes_sync_state`.
- [ ] **Step 2: Tests (metadata route):** `test_patch_metadata_updates_and_marks_dirty`, `test_patch_metadata_rejects_unknown_field_422`, `test_patch_metadata_404`, `test_patch_metadata_strips_control_characters`, `test_patch_metadata_recorded_at_null_clears`.
- [ ] **Step 3:** run → FAIL. **Step 4:** implement; hash while streaming in `_save_upload` (return `(size, sha)`), pull hashes after landing. **Step 5:** PASS + full laptop suite. **Step 6: Checkpoint.**

### Task 4: Backfill of `sha256` for existing rows

**Files:** Create `backend/services/sha_backfill.py`; Modify `backend/main.py` (start in `lifespan`); Test `tests/test_sha_backfill.py`

**Interfaces:**
- Produces: `run_backfill() -> dict` returning `{"hashed": n, "merged": n, "missing": n}`; `start_backfill_thread() -> threading.Event` (set when finished); `backfill_done() -> bool`.
- Behavior: for each row with `sha256 is None` whose file resolves, hash it. If two rows end up with the same hash, keep the one with the older `created_at`, delete the newer row **and its file** (unless both rows point at the same path), and `logger.warning` both filenames. Rows with no file are left alone (counted `missing`).

- [ ] **Step 1: Tests:** `test_backfill_hashes_rows_with_files`, `test_rows_without_files_are_left_alone`, `test_duplicate_hash_keeps_older_row_and_removes_newer_with_its_file`, `test_duplicate_rows_sharing_one_file_keep_the_file`, `test_backfill_is_idempotent`, `test_unreadable_file_is_skipped_not_fatal`, `test_lifespan_starts_backfill` (event set after startup in a TestClient).
- [ ] **Step 2–4:** FAIL → implement → PASS. **Step 5: Checkpoint — end of PR A.** Full laptop suite green.

### Task 5: Notes in the Session Info modal

**Files:** Modify `client/src/components/SessionInfoModal.tsx`, `client/src/lib/api.ts` (`LocalSession` gains optional `sha256, remote_rev, dirty, upload_requested, pending_delete, sync_state, notes`; add `patchSessionMetadata(id, changes)`); Test `client/src/components/SessionInfoModal.test.tsx` (new), `client/src/lib/api.test.ts`

**Interfaces:**
- Produces: `patchSessionMetadata(sessionId: string, changes: {track_name?: string; driver_name?: string; vehicle_name?: string; notes?: string; recorded_at?: string | null}): Promise<LocalSession>`; modal "Edit" mode edits filename (existing rename), driver, track, vehicle, notes; Save sends the rename only if the name changed and one metadata PATCH only for changed fields.

- [ ] **Step 1: Tests:** api: `patchSessionMetadata sends only given fields`, `surfaces the server message`; modal: `shows saved values`, `saves only changed fields in one PATCH`, `rename still uses the rename route`, `cancel restores values`, `shows a rejected value and keeps editing`.
- [ ] **Step 2–4:** FAIL → implement (keep existing modal style) → `npx vitest run` + `npx tsc` green. **Step 5: Checkpoint.**

---

# Phase 1 — Server skeleton and sign-in (PR B)

### Task 6: `server/` scaffold and local test infrastructure

**Files:** Create `server/pyproject.toml` (package `quickscope_server`, deps `fastapi, uvicorn[standard], sqlalchemy>=2, alembic, psycopg[binary]>=3.1, boto3, httpx, python-multipart`; dev `pytest, pytest-timeout`), `server/quickscope_server/{__init__,config}.py`, `server/compose.dev.yml` (`postgres:17` on 55433, `minio/minio` on 59000 with a bucket-init), `server/tests/conftest.py`; Modify `.gitignore` (`server/.venv`)

**Interfaces:**
- Produces: `config.Settings` (frozen dataclass) and `config.load_settings(env: Mapping[str, str] = os.environ) -> Settings` with fields `database_url, s3_endpoint_url, s3_bucket, s3_access_key, s3_secret_key, s3_region, github_client_id, github_client_secret, github_org, max_blob_bytes=256*1024*1024, min_client_version="0.0.0", token_ttl_days=90, server_version`; missing required values raise `ConfigError` naming the variable. Test fixtures: `settings`, `engine` (migrated, truncated per test), `blob_store` (MinIO bucket, emptied per test), `client` (TestClient with fake GitHub), `member_token`, `admin_token`.

- [ ] **Step 1:** create venv: `python3 -m venv server/.venv && server/.venv/bin/pip install -e "server[dev]"`; start infra `docker compose -f server/compose.dev.yml up -d`. **Step 2: Tests:** `test_load_settings_reads_env`, `test_missing_required_names_the_variable`, `test_defaults` (256 MiB, 90 days). **Step 3–4:** FAIL → implement → PASS. **Step 5: Checkpoint.**

### Task 7: Schema, migration, `rev` counter

**Files:** Create `server/quickscope_server/{models,db}.py`, `migrations/env.py`, `migrations/versions/0001_initial.py`; Test `server/tests/test_schema.py`

**Interfaces:**
- Produces: tables exactly as in the source's schema (`users.role check in ('member','admin')`, `api_tokens`, `sessions` with `recorded_at timestamp` (no tz), `rev_counter`; `sessions_rev` index; migration inserts `rev_counter(value=0)`). `db.make_engine(url) -> Engine`, `db.run_migrations(engine) -> None` (programmatic Alembic), `db.next_rev(conn) -> int`.

- [ ] **Step 1: Tests:** `test_upgrade_creates_tables_and_one_counter_row`, `test_role_check_rejects_unknown_role`, `test_recorded_at_has_no_time_zone` (round-trip `datetime(2026,10,9,20,17,51)` unchanged), `test_next_rev_increments_by_one`, `test_next_rev_is_serialised_under_concurrency` (16 threads each insert a session; revs are 1..16 with no gaps and `rev` order equals commit order), `test_migration_matches_models`.
- [ ] **Step 2–4:** FAIL → implement → PASS. **Step 5: Checkpoint.**

### Task 8: GitHub sign-in, API tokens, roles, meta, admin CLI

**Files:** Create `server/quickscope_server/{github,tokens,auth,app,admin}.py`; Test `server/tests/test_auth.py`, `test_admin.py`

**Interfaces:**
- `github.GitHubClient` protocol: `token_belongs_to_app(token: str) -> bool` (calls `POST /applications/{client_id}/token` with the app credentials), `get_login(token: str) -> str`, `is_org_member(token: str, login: str, org: str) -> bool`; `HttpGitHubClient(settings, http: httpx.Client)`; tests use a `FakeGitHub` implementing it.
- `tokens.issue_token(conn, user_id: UUID, now: datetime, ttl_days: int) -> tuple[str, datetime]` (returns raw token, expiry; stores `sha256(token)`), `tokens.verify_token(conn, raw: str, now: datetime) -> User | None` (None if unknown, expired, revoked, or user `disabled_at` set), `User(id, github_login, role)`.
- `app.create_app(settings, blob_store, github, engine) -> FastAPI`; routes: `GET /v1/meta -> {"server_version", "min_client_version", "github_client_id"}` (no auth); `POST /v1/auth/github` body `{"github_token"}` → `{"api_token", "expires_at", "user": {"login", "role"}}`; 401 if the token isn't ours or user not in the org (distinct `detail` codes `not_our_app`, `not_in_org`); creates the user as `member` on first sign-in, updates login otherwise; disabled user → 403 `disabled`.
- `auth.current_user` and `auth.require_admin` FastAPI dependencies (401 missing/invalid token, 403 for member on admin routes).
- `admin` CLI: `python -m quickscope_server.admin set-role <login> <member|admin>`, `disable <login>`, `enable <login>`, `list`.

- [ ] **Step 1: Tests:** `test_meta_needs_no_auth`, `test_sign_in_creates_member_and_returns_working_token`, `test_second_sign_in_keeps_role`, `test_token_from_other_app_refused`, `test_non_member_of_org_refused`, `test_disabled_user_cannot_sign_in_and_existing_tokens_stop_working`, `test_expired_token_401` (clock injected), `test_revoked_token_401`, `test_only_hash_of_token_is_stored`, `test_github_token_never_stored`, `test_member_cannot_reach_admin_dependency`, `test_admin_cli_set_role_disable_enable_list`.
- [ ] **Step 2–4:** FAIL → implement → PASS. **Step 5: Checkpoint.**

---

# Phase 2 — Sync API (PR B, continued)

### Task 9: Blob store adapter

**Files:** Create `server/quickscope_server/blobs.py`; Test `server/tests/test_blobs.py`

**Interfaces:**
- `BlobStore` protocol and `S3BlobStore(settings)` (boto3, path-style addressing so MinIO works): `exists(sha: str) -> bool`, `put_file(sha: str, path: Path) -> None` (key `blobs/<sha>`), `presigned_get_url(sha: str, expires_s: int = 300) -> str`, `delete(sha: str) -> None`, `list_blobs() -> Iterator[tuple[str, datetime]]` (sha, last modified).

- [ ] **Step 1: Tests (MinIO):** `test_put_then_exists`, `test_missing_blob_does_not_exist`, `test_presigned_url_downloads_the_bytes_and_supports_range` (fetch with `Range: bytes=2-5`), `test_presigned_url_expires_in_300s` (parse `X-Amz-Expires`), `test_delete_is_idempotent`, `test_list_blobs_returns_keys_and_times`.
- [ ] **Step 2–4:** FAIL → implement → PASS. **Step 5: Checkpoint.**

### Task 10: Blob upload and download routes

**Files:** Modify `server/quickscope_server/app.py`; Create `server/quickscope_server/blob_routes.py`; Test `server/tests/test_blob_routes.py`

**Interfaces:**
- `PUT /v1/blobs/{sha256}` (auth): if the blob exists → `200 {"exists": true}` without reading the body; else stream the body to a temp file hashing as it arrives; over `max_blob_bytes` → `413` (temp file deleted); hash ≠ path → `422 {"detail": "hash_mismatch"}` (temp deleted); else `put_file`, delete temp, `200 {"exists": false}`. Path must match `^[0-9a-f]{64}$` else `422`.
- `GET /v1/blobs/{sha256}` (auth): `302` to `presigned_get_url`; `404` if the blob doesn't exist.

- [ ] **Step 1: Tests:** `test_upload_stores_blob`, `test_upload_existing_blob_skips_body` (send a body that would fail hashing; still 200), `test_hash_mismatch_422_and_nothing_stored`, `test_over_cap_413` (settings `max_blob_bytes=1024`, send 2 KiB), `test_chunked_body_without_content_length_is_hashed_and_capped`, `test_bad_sha_in_path_422`, `test_upload_requires_token_401`, `test_download_redirects_to_presigned_url_that_serves_the_bytes`, `test_download_missing_404`, `test_temp_files_removed_after_every_outcome`.
- [ ] **Step 2–4:** FAIL → implement (stream via `request.stream()`, temp file in a configurable dir) → PASS. **Step 5: Checkpoint.**

### Task 11: Sessions and changes API

**Files:** Create `server/quickscope_server/sessions_api.py`; Modify `app.py`; Test `server/tests/test_sessions_api.py`

**Interfaces:**
- Row JSON: `{sha256, size_bytes, filename, track_name, driver_name, vehicle_name, recorded_at (naive ISO | null), duration_s, lap_count, notes, uploaded_by (login), created_at, updated_at, deleted_at, rev}`.
- `PUT /v1/sessions/{sha256}` body = metadata fields + `size_bytes`: `409 {"detail":"blob_missing"}` if no blob; if the row exists, returns it **unchanged** (even if soft-deleted); else inserts with a new `rev`, `uploaded_by` = caller → `200`.
- `PATCH /v1/sessions/{sha256}` body = any subset of the eight metadata fields (extra keys 422): sets them, new `rev`, `updated_at = now()`; same fields give same state (no new `rev` if nothing changed); 404 unknown; 409 `deleted` if soft-deleted.
- `DELETE /v1/sessions/{sha256}` (**admin only**, 403 for member): sets `deleted_at`, new `rev`; already deleted → 200 unchanged; 404 unknown.
- `POST /v1/sessions/{sha256}/restore` (**admin only**): clears `deleted_at`, new `rev`; not deleted → 200; blob gone → `410`.
- `GET /v1/changes?since={rev}&limit=500` → `{"changes": [row...], "next_since": int, "more": bool}` ordered by `rev`, tombstones included; `limit` 1–500; `next_since` = last row's `rev` (or `since` if empty); `more` = rows remain.

- [ ] **Step 1: Tests:** `test_put_requires_blob`, `test_put_creates_row_with_uploader_and_rev`, `test_put_twice_returns_existing_unchanged`, `test_put_of_deleted_session_returns_it_still_deleted`, `test_patch_sets_fields_and_bumps_rev`, `test_patch_with_no_change_keeps_rev`, `test_patch_unknown_field_422`, `test_patch_deleted_409`, `test_member_cannot_delete_even_their_own_upload_403` (**decision**), `test_admin_delete_sets_tombstone_and_rev`, `test_delete_twice_ok`, `test_restore_admin_only_403_for_member`, `test_restore_clears_tombstone`, `test_restore_after_blob_deleted_410`, `test_changes_orders_by_rev_and_includes_tombstones`, `test_changes_pagination_boundary` (**Review Focus 2**: 3 rows, `limit=3` → `more=false`, then `since=next_since` → empty, `next_since` unchanged), `test_changes_more_true_when_rows_remain`, `test_changes_limit_validation_422`, `test_two_uploaders_of_the_same_file_get_one_row` (concurrent PUTs), `test_recorded_at_round_trips_without_zone`.
- [ ] **Step 2–4:** FAIL → implement (every write inside one transaction that calls `db.next_rev`) → PASS. **Step 5: Checkpoint.**

### Task 12: Garbage collection

**Files:** Create `server/quickscope_server/gc.py`; Test `server/tests/test_gc.py`

**Interfaces:**
- `run_gc(engine, blob_store, now: datetime) -> dict` returning `{"deleted_session_blobs": n, "orphan_blobs": n}`; also `python -m quickscope_server.gc`. Deletes the blob of a session whose `deleted_at < now - 30 days`; deletes blobs with no `sessions` row whose last-modified is older than 1 day. Never deletes a blob whose session is not deleted. Session rows (tombstones) stay.

- [ ] **Step 1: Tests:** `test_blob_of_old_deleted_session_is_removed`, `test_blob_of_recently_deleted_session_is_kept`, `test_blob_of_live_session_is_never_removed`, `test_orphan_older_than_a_day_removed_and_newer_kept`, `test_restore_after_gc_is_410`, `test_gc_is_idempotent`.
- [ ] **Step 2–4:** FAIL → implement → PASS. **Step 5: Checkpoint.**

### Task 13: Server CI job and README

**Files:** Create `.github/workflows/server.yml` (runs on PRs touching `server/**`: Postgres 17 + MinIO service containers, installs `server[dev]`, runs `pytest server/tests`; **no image build or push**), `server/README.md` (how to run tests locally with `compose.dev.yml`, env variable list, the admin CLI; states plainly that deployment is not covered); Test: the workflow file parses (`python -c "import yaml…"`).

- [ ] **Step 1:** write both files. **Step 2:** `python -c "import yaml;yaml.safe_load(open('.github/workflows/server.yml'))"` → no error. **Step 3:** run the whole server suite: `server/.venv/bin/python -m pytest server/tests -q` → all pass. **Step 4: Checkpoint — end of PR B.**

---

# Phase 3 — Laptop sync (PR C)

### Task 14: Sync settings, credentials, state file, client version

**Files:** Modify `backend/services/settings_store.py` (new key `sync_server_url`, default `""`, validator accepts `""`, `https://…`, or `http://localhost…`/`127.0.0.1` for development; max 200 chars), `backend/sanitize.py` (`validate_sync_url`), `requirements.txt` (`keyring`), `backend/quickscope-backend.spec` (`collect_submodules("keyring.backends")`), `electron/main.cjs` (pass `QUICKSCOPE_VERSION` = `app.getVersion()` in the backend's env); Create `backend/services/token_store.py`, `backend/services/sync_state.py`, `backend/version.py`; Test `tests/test_sync_settings.py`, `tests/test_token_store.py`, `tests/test_sync_state.py`

**Interfaces:**
- `token_store.save_token(token: str) -> None`, `load_token() -> str | None`, `clear_token() -> None`: OS credential store (`keyring`, service `quickscope-sync`); if no keyring backend is available, a `0600` file `sync_token` in the data dir plus `logger.warning`; never `settings.json`.
- `sync_state`: JSON file `sync_state.json` in the data dir: `load() -> dict` with `cursor: int = 0`, `user: {"login","role"} | None`, `notices: list[str]`, `last_sync: str | None`; `save(state: dict) -> None`, `add_notice(text: str) -> None`, `clear_notices() -> None`, `reset() -> None` (sign-out clears cursor, user, notices).
- `version.CLIENT_VERSION: str` from `QUICKSCOPE_VERSION`, default `"0.0.0"`; `version.is_older(a: str, b: str) -> bool` (dotted-integer compare).

- [ ] **Step 1: Tests:** `test_sync_url_default_empty`, `test_sync_url_validation` (accepts `""`, `https://x.example`, `http://localhost:8001`; rejects `http://evil.example`, `ftp://x`, `javascript:x`, 300 chars), `test_token_roundtrip_with_fake_keyring`, `test_token_falls_back_to_0600_file_when_no_keyring` (POSIX), `test_token_never_in_settings_json`, `test_clear_token`, `test_sync_state_defaults_and_roundtrip`, `test_sign_out_reset_clears_cursor`, `test_is_older_cases` (`"1.2.0"<"1.10.0"`, equal, `"0.0.0"`).
- [ ] **Step 2–4:** FAIL → implement → PASS; full laptop suite. **Step 5: Checkpoint.**

### Task 15: Sync client

**Files:** Create `backend/services/sync_client.py`; Test `tests/test_sync_client.py` (uses `httpx.MockTransport`)

**Interfaces:**
- Exceptions: `SyncError` base; `SyncUnreachable` (network error/timeout), `SyncUnauthorized` (401), `SyncForbidden` (403), `SyncConflict(detail: str)` (409), `SyncRejected(status: int, detail: str)`.
- `SyncClient(base_url: str, token: str | None, http: httpx.Client | None = None)` with: `meta() -> dict` (3 s timeout, no token), `github_sign_in(github_token: str) -> dict`, `changes(since: int, limit: int = 500) -> dict`, `put_blob(sha: str, path: Path) -> bool` (streams the file; returns `exists`), `blob_url(sha: str) -> str` (follows nothing: returns the `Location` of the 302), `put_session(sha: str, row: dict) -> dict`, `patch_session(sha: str, fields: dict) -> dict`, `delete_session(sha: str) -> dict`, `restore_session(sha: str) -> dict`.

- [ ] **Step 1: Tests:** one per call asserting method, path, `Authorization` header, body, and returned value; `test_unreachable_maps_connect_and_timeout_errors`, `test_401_403_409_mapped`, `test_put_blob_streams_without_loading_the_file` (assert a generator body), `test_meta_sends_no_token`, `test_blob_url_returns_location_without_following`.
- [ ] **Step 2–4:** FAIL → implement → PASS. **Step 5: Checkpoint.**

### Task 16: Sync loop

**Files:** Create `backend/services/sync_loop.py`; Test `tests/test_sync_loop.py` (fake `SyncClient`), `tests/test_sync_integration.py` (real server)

**Interfaces:**
- Consumes: `session_store`, `SyncClient`, `sync_state`, `sha_backfill.backfill_done`, `aim_pull_progress.snapshot()`.
- Produces: `run_pass(client: SyncClient) -> PassResult` (dataclass: `pulled, uploaded, patched, deleted: int`, `stopped: str | None` where `stopped in {None, "unreachable", "unauthorized", "incompatible"}`) doing, in order: (1) `meta()`; if `CLIENT_VERSION` older than `min_client_version` → `stopped="incompatible"`; (2) pull pages from `sync_state.cursor` until `more` is false, applying each page in one `sessions.json` write then saving the cursor — new sha → row with no file (`remote_rev` set); known sha → update fields **not in `dirty`** with `from_server=True`; tombstone → remove the row **but keep the file**; (3) uploads — only rows with a file, `sha256`, `remote_rev is None`, `upload_requested`, `index_status != "pending"`: `put_blob` then `put_session`, store `remote_rev`, clear `upload_requested` and `dirty`; if `put_session` returns a row already present (another laptop uploaded it) adopt its `rev` and then PATCH remaining `dirty` fields; (4) edits — rows with `remote_rev` and non-empty `dirty`: PATCH those fields, store `rev`, remove a field from `dirty` **only if its local value equals the value sent**; (5) deletes — rows with `pending_delete`: `delete_session`, then remove the row; `SyncForbidden` → clear `pending_delete`, `sync_state.add_notice(...)`, never retry. `SyncUnauthorized` anywhere → `stopped="unauthorized"`, keep all queued work. A `SyncRejected(413)` on upload clears `upload_requested` and adds a notice.
- `class SyncRunner`: `start()`, `stop()`, `request_pass()`, `status() -> dict` (`state in {"off","idle","syncing","offline","signed_out","update_required"}`, `last_sync`, `queued_uploads`, `notices`); thread loop: 60 s interval while reachable, doubling backoff to 300 s after `unreachable`, one pass at a time, skips while an AiM pull is active or live view is connected, waits for `backfill_done()`.

- [ ] **Step 1: Tests (fake client):** `test_pull_adds_remote_only_rows`, `test_pull_updates_non_dirty_fields_and_keeps_dirty_ones`, `test_pull_tombstone_removes_row_but_keeps_file` (**decision**), `test_pull_tombstone_for_unknown_sha_is_ignored`, `test_pull_pages_advance_cursor_and_survive_empty_page` (**Review Focus 2**), `test_cursor_saved_only_after_page_applied`, `test_upload_only_for_requested_rows` (**manual upload**), `test_upload_skips_pending_index_rows`, `test_upload_clears_request_and_dirty_and_stores_rev`, `test_upload_adopts_existing_row_and_patches_dirty`, `test_patch_clears_dirty_only_if_value_unchanged_since_send` (**Review Focus 3**: edit from the fake client's `patch_session` callback), `test_forbidden_delete_clears_pending_and_notifies`, `test_delete_success_removes_row`, `test_401_stops_pass_keeps_queue_and_marks_signed_out` (**Review Focus 4**), `test_413_clears_request_with_notice`, `test_old_client_stops_with_update_required`, `test_unreachable_stops_and_backs_off` (intervals 60→120→240→300→300), `test_pass_skipped_during_logger_pull_and_live`, `test_waits_for_backfill`, `test_single_pass_at_a_time`.
- [ ] **Step 2: Integration test (skipped unless `server/.venv` and test infra are present):** starts the real server with `server/.venv/bin/python -m uvicorn` on a free port against the compose.dev Postgres+MinIO and a fake GitHub (env `QUICKSCOPE_TEST_FAKE_GITHUB=1` honored only by a test app factory in `server/tests/`); two laptop data dirs; assert `test_requested_upload_reaches_second_laptop_as_on_server`, `test_edit_on_one_laptop_reaches_the_other`, `test_team_delete_removes_row_elsewhere_but_not_the_file`, `test_unrequested_session_never_leaves_the_laptop`.
- [ ] **Step 3–5:** FAIL → implement → PASS (unit); run integration with infra up. **Step 6: Checkpoint.**

### Task 17: Download on demand, sign-in, and sync routes

**Files:** Create `backend/services/sync_files.py`, `backend/routes/sync.py`; Modify `backend/main.py` (include router; start `SyncRunner` in `lifespan`; stop on shutdown), `backend/routes/sessions.py` (`load_session`, `DELETE /api/sessions/{id}`, `GET /api/sessions`); Test `tests/test_sync_files.py`, `tests/test_sync_routes.py`, `tests/test_local_delete.py`

**Interfaces:**
- `sync_files.download_session(session_id: str, client: SyncClient) -> Path`: URL from `client.blob_url(sha)`; writes `<filename>.part` in `data/sessions/` with `Range: bytes=<size of .part>-` when a `.part` exists; hashes while writing; hash match → rename into place using the `_2`/`_3` rule on a name clash, store the final `filename`; hash mismatch → delete `.part`, retry once from byte 0, then raise `DownloadError`.
- `GET /api/sync/status` → `{"configured": bool, "signed_in": bool, "user": {"login","role"} | null, "state": str, "last_sync": str|null, "queued_uploads": int, "notices": [str]}`.
- `POST /api/sync/sign-in/start` → `{"user_code","verification_uri","device_code","interval","expires_in"}` (GitHub device flow using the `github_client_id` from `meta()`); `POST /api/sync/sign-in/poll` body `{device_code}` → `{"status": "pending"|"signed_in"|"error", "user": …}` (on success: `github_sign_in` → store token + `sync_state.user`); `POST /api/sync/sign-out`; `POST /api/sync/now`; `POST /api/sync/notices/clear`.
- `POST /api/sync/upload` body `{"ids": [str]}` sets `upload_requested=True` on rows that have a file (rows without one are reported in `skipped`), requests a pass; returns `{"queued": [...], "skipped": [...]}`.
- `POST /api/sessions/{id}/delete-for-team`: **admin only** (403 from the stored role; the server enforces too); sets `pending_delete=True`, requests a pass.
- `DELETE /api/sessions/{id}` becomes **remove from this laptop**: deletes the file and the cache entries; if the row has `remote_rev` (on the server) it **stays** as `on_server`; otherwise the row is removed as today.
- `POST /api/sessions/{id}/load` for a row with no file but `remote_rev` and `sha256`, when signed in: downloads first, then loads; otherwise the existing 400.

- [ ] **Step 1: Tests (files):** `test_download_verifies_hash_and_renames`, `test_download_resumes_from_part_with_range`, `test_hash_mismatch_deletes_part_retries_once_then_errors` (**Review Focus 5**), `test_name_clash_uses_suffix_rule`, `test_interrupted_download_leaves_resumable_part`.
- [ ] **Step 2: Tests (routes):** `test_status_when_unconfigured`, `test_sign_in_start_and_poll_flow` (fake GitHub endpoints through `httpx.MockTransport`), `test_sign_in_stores_token_in_token_store_not_settings`, `test_sign_out_clears_token_state_and_cursor`, `test_upload_marks_requested_and_reports_skipped`, `test_delete_for_team_forbidden_for_member`, `test_delete_for_team_sets_pending_for_admin`, `test_load_downloads_remote_only_session_first`, `test_load_offline_for_remote_only_gives_clear_error`.
- [ ] **Step 3: Tests (local delete):** `test_remove_from_laptop_keeps_row_for_synced_session`, `test_remove_from_laptop_deletes_unsynced_row_outright`, `test_remove_from_laptop_never_marks_pending_delete`.
- [ ] **Step 4–6:** FAIL → implement → PASS + full laptop suite. **Step 7: Checkpoint.**

### Task 18: Client API layer

**Files:** Modify `client/src/lib/api.ts`, `client/src/lib/api.test.ts`

**Interfaces:**
- Produces: types `SyncState = 'local_only'|'queued'|'synced'|'edited'|'on_server'|'missing'|'deleting'`, `SyncStatus`, `DeviceCode`; functions `getSyncStatus()`, `startSignIn()`, `pollSignIn(deviceCode)`, `signOutOfTeam()`, `syncNow()`, `clearSyncNotices()`, `uploadToTeam(ids: string[]) -> {queued: string[]; skipped: string[]}`, `deleteForTeam(id)`; `deleteSession` doc comment now says "remove from this laptop".

- [ ] **Step 1: Tests:** each function's URL, method and body; error messages from `detail`. **Step 2–4:** FAIL → implement → PASS + `npx tsc`. **Step 5: Checkpoint.**

### Task 19: Team Sync settings

**Files:** Create `client/src/components/settings/TeamSyncSettings.tsx`; Modify `client/src/components/SettingsDialog.tsx`; Test `client/src/components/settings/TeamSyncSettings.test.tsx`

**Interfaces:** A "Team sync" section: server URL field (saved through `updateSettings`), status line from `getSyncStatus` (polled every 5 s while the dialog is open), **Sign in with GitHub** (shows `user_code` and `verification_uri`, polls at the returned interval), **Sign out**, notices list with Dismiss, "Update QuickScope to keep syncing" when `state == 'update_required'`.

- [ ] **Step 1: Tests:** `shows "not configured" until a URL is saved`, `sign-in shows the code and polls until signed in`, `shows who is signed in and their role`, `sign-out calls the route`, `shows and dismisses notices`, `shows the update message`, `rejects an http URL for a non-localhost host with the server's message`.
- [ ] **Step 2–4:** FAIL → implement → PASS + `npx tsc`. **Step 5: Checkpoint.**

### Task 20: Session list — status badges, Upload to team, two deletes

**Files:** Modify `client/src/components/SessionBrowser.tsx`; Test `client/src/components/SessionBrowser.sync.test.tsx` (new), adapt `SessionBrowser.test.tsx`

**Interfaces:** Each row shows a badge from `sync_state` (labels: Local only, Queued to upload, Synced, Edited, On server, Missing file, Deleting); rows have a checkbox for multi-select; a toolbar button **Upload to team** (enabled when signed in and selected rows have files; calls `uploadToTeam`) and a per-row upload icon; row actions: **Remove from this laptop** (the existing trash action, confirm text "Remove the file from this laptop? It stays on the team server." for synced sessions, and the old text for local-only ones) and **Delete for team** (visible only when `getSyncStatus().user.role === 'admin'` and the row is on the server; confirm text says other laptops keep their files); On-server rows are openable (download happens on open, with a spinner); the list polls `getSyncStatus` every 5 s only when sync is configured.

- [ ] **Step 1: Tests:** `shows a badge per sync state`, `upload-to-team sends the selected ids`, `upload button disabled when signed out`, `remove-from-laptop on a synced row keeps it listed as On server`, `delete-for-team hidden for members`, `delete-for-team confirm wording and call for admins`, `opening an On-server row loads it`, `no sync polling when not configured`.
- [ ] **Step 2–4:** FAIL → implement within `AGENT.md` rules → PASS; `npx vitest run` and `npx tsc` green. **Step 5: Run the app (`run` skill) and check the screens by eye.** **Step 6: Checkpoint.**

### Task 21: Packaging and docs for the laptop side

**Files:** Modify `backend/quickscope-backend.spec` (verify `keyring.backends` bundled), `docs/PACKAGING.md`, `AGENT.md` and `CONTEXT.md` (sync section: keys, states, the two deletes, no default server), `README.md` (team sync setup for a dev: run `server/compose.dev.yml`, set the URL); Test: build the frozen backend into the scratchpad and smoke-test it.

- [ ] **Step 1:** `pyinstaller quickscope-backend.spec --noconfirm --distpath <scratch>/dist --workpath <scratch>/work` from `backend/`. **Step 2:** run the binary from `cwd=/` with `QUICKSCOPE_DATA_DIR` on a temp old-style library; `GET /api/health` answers, `GET /api/sync/status` returns `configured:false`, `GET /api/sessions` lists rows with `sync_state` and the new keys. **Step 3:** update the docs. **Step 4: Checkpoint — end of PR C.** Full laptop suite, server suite, `npx vitest run`, `npx tsc` all green.

---

## Self-Review

- **Spec coverage:** source sections → Context/migration (T2 keys, T14 `migrate_legacy` kept), Data model (T7, T2), Sync protocol and loop (T11, T15, T16), Conflicts and deletes (T11, T16, T17), File transfer (T9, T10, T17), Auth (T8, T14, T17, T19), Compatibility (`meta`, T14, T16), Cleanup (T12), CI (T13). Design decisions → manual upload (T16 `upload_requested`, T17 `/upload`, T20), admin-only delete (T11, T17, T20), two deletes and keep-local-file (T16 tombstone, T17 `DELETE`), no default URL (T14). Out of scope per user: deployment, production compose, backups.
- **Signature consistency:** `update_session(..., from_server=…)`, `derive_sync_state`, `SyncClient` method names, `run_pass`/`PassResult`, `sync_state` helpers and route names are used identically across T2–T20.
- **Calls made here (change any):** the real-server integration test runs the server in a subprocess from `server/.venv` so the laptop venv gets no server dependencies; `409 blob_missing` for `PUT /v1/sessions` without a blob; tombstone rows are kept forever and only blobs are garbage-collected; metadata edit UI is limited to filename, driver, track, vehicle and notes (no car picker, no tags).
- **Unverifiable here:** GitHub's real device flow and org check (only exercised against fakes), Windows/Linux keyring behaviour, and the Electron `QUICKSCOPE_VERSION` change are untested end-to-end.
