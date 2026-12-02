# Continuous Integration

QuickScope uses **GitHub-hosted runners** for all CI.

## Workflows

| Workflow | When | Purpose |
|----------|------|---------|
| [ci.yml](../.github/workflows/ci.yml) | PRs targeting `main`, `workflow_dispatch` | Tests, Docker smoke |
| [release.yml](../.github/workflows/release.yml) | `workflow_dispatch` only | Desktop installers (all platforms, signed/notarized when secrets exist) published to a permanent GitHub Release tagged `v<package.json version>` |

### CI jobs (`ci.yml`)

| Job | Runner | What it proves |
|-----|--------|----------------|
| `backend` | `ubuntu-latest` | `pytest -m "not dll"` |
| `windows` | `windows-latest` | MatLabXRK DLL regression, plus the Windows-only tests in `test_entry.py` and `test_parse_fallback.py` |
| `frontend` | `ubuntu-latest` | TypeScript (`npm run check`), Vitest, Vite build |
| `freeze` | Ubuntu, Windows, macOS | PyInstaller freeze of the backend, booted to `/api/health`, fixture upload and export |
| `audit` | `ubuntu-latest` | `npm audit --audit-level=high` |
| `docker` | `ubuntu-latest` | `docker compose build` + backend `/api/health` healthcheck |

Desktop installers are **not** built on PRs. Use `workflow_dispatch` input `skip_docker` to debug faster.

### Release jobs (`release.yml`)

Run from **Actions → Release → Run workflow**. `prepare` reads the version from `package.json` and fails immediately if tag `v<version>` already exists. The `build` matrix (win-x64, mac-arm64, mac-x64-intel, linux-x64, linux-arm64) then produces installers, and `release` creates the tag on the selected commit and publishes a GitHub Release with every installer attached. Release assets never expire; the intermediate workflow artifacts are kept for one day.

Parser coverage uses pytest markers (`dll`, `libxrk`) — there are no separate “regression” workflow files.

## Parser fixtures

DLL and libxrk tests need a real `.xrk` in `tests/fixtures/`. The canonical pair is **committed to git**:

- `tests/fixtures/endurance_CT16-EV_Standardized_a_5816.xrk`
- `tests/fixtures/endurance_CT16-EV_Standardized_a_5816_rs.csv`

**Docker note:** Production Linux deployments use libxrk via `docker compose` (see the `docker` CI job). The AiM DLL runs only on Windows (dev machines and the `windows` job).

The Windows job fetches the MatLabXRK DLL from [laz-/xrk](https://github.com/laz-/xrk) at a pinned commit.

## AiM live / download protocol tests

Three layers, so the device protocol is tested on every PR without hardware:

1. **Fake logger (always runs).** `tests/fake_aim_device.py` is an in-process TCP server that answers
   `AimLiveClient` the way the EVO5 does (hello, enumeration, channel layout, live polling, session list)
   and can simulate drops, stalls, a silent hello and line noise. `tests/test_aim_live_client.py` drives
   the real client against it. Nothing to download.
2. **Committed live captures (always runs).** `tests/test_aim_live.py` replays Race Studio live sessions
   trimmed into `docs/protocol/captures/fixtures/`.
3. **Pull/download replay (runs when streams are available).** `tests/test_aim_download.py` and
   `tests/test_aim_primary_download.py` replay Race Studio / QuickScope pull captures. Those captures are not committed; `scripts/extract_aim_streams.py` keeps only the AiM TCP
   payload bytes (`<stem>.server.bin.gz` / `<stem>.client.bin.gz`). The `backend` job downloads them from the
   **`aim-streams-v1`** release into `tests/fixtures/aim_streams/`; if the release is missing, those tests skip.

Tests look for a capture in this order: `$QUICKSCOPE_AIM_CAPTURES`, `tests/fixtures/aim_streams/`, the repo
root, then `~/Downloads` (extracted `.bin.gz` or raw `.pcapng`).

Publish or refresh the streams (the repo is public, so release assets are public):

```bash
python scripts/extract_aim_streams.py ~/Downloads
scripts/publish_aim_streams_release.sh
```

## Required checks (to do)

The `main` ruleset has no required status checks, so a red CI run does not block a merge. A repo admin
should add `backend`, `windows`, `frontend`, `audit` and `docker` as required checks.

## Local commands

```powershell
npm run test          # unit regression (no DLL)
npm run test:libxrk   # libxrk parser on XRK fixtures (no DLL)
npm run test:dll      # DLL integration (Windows + fixtures)
npm run check         # TypeScript only

.venv\Scripts\python.exe scripts\validate_dll.py tests\fixtures
```

## Composite actions

| Action | Role |
|--------|------|
| [desktop-build](../.github/actions/desktop-build/action.yml) | `electron-builder` after PyInstaller + Vite |

## Test layers

| Layer | Files | What it proves |
|-------|-------|----------------|
| Unit | `test_state_helpers`, `test_stores`, `test_lap_detection`, `test_session_cache`, `test_aim_*` | Pure logic and protocol parsing |
| API | `test_api_workflow.py`, `test_origins.py`, `test_aim_routes.py`, `test_live_ws_*.py` | FastAPI routes and the live WebSocket on synthetic sessions |
| Real session | `test_e2e_real_session.py` | Committed CT16-EV `.xrk` vs Race Studio CSV |
| Process (`e2e`) | `test_e2e_process.py` | Real backend process + WebSocket |
| Parser | `test_dll_regression.py`, `test_libxrk_regression.py`, `test_parse_fallback.py` | DLL (`windows` job) / libxrk (`backend` job) |
| Frontend | `client/src/**/*.test.ts(x)` | Vitest (`frontend` job) |

Skip the slow layers while iterating: `pytest -m "not dll and not libxrk and not e2e"`.

**macOS desktop:** `desktop-build` passes a single-arch `mac.target` override per job. arm64 builds on `macos-latest`; x64 builds on `macos-15-intel` (native Intel, not cross-compile). **Linux desktop:** x64 and arm64 use `ubuntu-latest` / `ubuntu-24.04-arm`; both need `libasound2t64` (not `libasound2`). **No Windows arm64 build:** PyPI has no `pyarrow` `win_arm64` wheels ([apache/arrow#47195](https://github.com/apache/arrow/issues/47195)), and compiling Arrow C++ in CI is too slow. Windows on ARM runs the `win-x64` installer under built-in x64 emulation. Revisit once official wheels ship.
