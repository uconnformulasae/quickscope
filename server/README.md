# QuickScope sync server

The team sync server: one shared library of AiM sessions. Laptops keep working offline and
sync to this server when they can reach it. Design: `docs/superpowers/specs/2026-12-02-sync-server-design.md`
(and the architecture document next to it).

**This folder covers building and testing the server. It does not cover deploying it**
(a host, Caddy/TLS, a storage bucket, a GitHub OAuth app, backups) — that is a separate job.

## What it does

- `GET /v1/meta` – version and the minimum client version (no token needed).
- `POST /v1/auth/github` – exchange a GitHub token for an API token. Only members of the
  configured GitHub organization get one; the GitHub token is not stored.
- `PUT /v1/blobs/{sha256}` – upload a file; the server checks that its bytes hash to `sha256`.
- `GET /v1/blobs/{sha256}` – `302` to a presigned download link (valid 5 minutes).
- `GET /v1/changes?since=<rev>&limit=500` – what changed since a revision, deletions included.
- `PUT|PATCH|DELETE /v1/sessions/{sha256}` and `POST .../restore` – metadata and tombstones.
- `GET /v1/sessions/deleted` – deleted sessions and whether each can still be restored (admins).
  Deleting and restoring are admin-only.

## Running the tests

```bash
python3 -m venv server/.venv
server/.venv/bin/pip install -e "server[dev]"
docker compose -f server/compose.dev.yml up -d          # Postgres on port 55433
server/.venv/bin/python -m pytest server/tests -q
```

The tests start their own S3-compatible store (moto) in-process, so only Postgres needs Docker.
Set `QS_TEST_DATABASE_URL` to use a different Postgres.

## Settings (environment variables)

| Variable | Needed | Meaning |
| --- | --- | --- |
| `DATABASE_URL` | yes | `postgresql+psycopg://user:pass@host/db` |
| `S3_BUCKET`, `S3_ACCESS_KEY`, `S3_SECRET_KEY` | yes | the file store (any S3-compatible service) |
| `S3_ENDPOINT_URL`, `S3_REGION` | no | endpoint (needed for R2) and region (default `auto`) |
| `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, `GITHUB_ORG` | yes | the OAuth app and the organization whose members may sign in |
| `MAX_BLOB_BYTES` | no | largest file accepted, default 268435456 (256 MiB) |
| `MIN_CLIENT_VERSION` | no | older desktop builds are told to update, default `0.0.0` |
| `TOKEN_TTL_DAYS` | no | API token lifetime, default 90 |
| `UPLOAD_TMP_DIR` | no | where uploads are staged while being hashed |

## Admin commands

There is no admin screen. An admin is a GitHub user whose role is `admin`.

```bash
python -m quickscope_server.admin set-role <github-login> admin   # also creates the user ahead of time
python -m quickscope_server.admin set-role <github-login> member
python -m quickscope_server.admin disable <github-login>          # every token of that user stops working
python -m quickscope_server.admin enable <github-login>
python -m quickscope_server.admin list
```

Clean-up job (run daily): `python -m quickscope_server.gc` removes files of sessions deleted more than
30 days ago, and files that never got a session row.
