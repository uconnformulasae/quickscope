# QuickScope — Packaging & Release Guide

Turns the dev app (Python backend + React frontend) into a double-click
installer for Mac and Windows.

## What users get

| Platform | Installer | Size |
|---|---|---|
| macOS (Apple Silicon) | `QuickScope-mac-arm64.dmg` | ~205MB |
| macOS (Intel) | `QuickScope-mac-x64.dmg` | ~215MB |
| Windows (x64) | `QuickScope-windows-x64.exe` | ~175MB |
| Linux (x64) | `QuickScope-linux-x64.AppImage` | ~255MB |
| Linux (ARM) | `QuickScope-linux-arm64.AppImage` | ~250MB |

File names carry no version; the release tag (`v<version>`) does.

All installers are self-contained — users don't need Python or Node.

### User install flow

**Mac:** Download the `.dmg`, double-click, drag QuickScope to Applications,
launch from Launchpad or Applications. If the build is unsigned:
1. Double-click `QuickScope.app` once (macOS shows an unverified developer warning; click **Done**).
2. Open **System Settings → Privacy & Security**, scroll down to **Security**, and click **Open Anyway**.
3. Enter your password or Touch ID and confirm **Open**.
*(Alternatively, run `xattr -cr /Applications/QuickScope.app` in Terminal).*

**Windows:** Download the `.exe`, double-click. Because the build is unsigned,
SmartScreen shows a blue "Windows protected your PC" screen — click
**More info → Run anyway**. Future launches from the Start menu or desktop
shortcut don't prompt.

## Architecture (packaged app)

```
QuickScope.app / QuickScope.exe
├─ Electron shell                    (serves the UI, owns the window)
│    ↓ spawns on startup
├─ quickscope-backend                (PyInstaller-frozen FastAPI + parsers)
│    binds to 127.0.0.1:<free-port>
│    reads/writes to user data dir
│    All platforms: libxrk only (no MatLabXRK DLL in installers)
│
└─ User data directory               (persists across reinstalls)
     macOS:    ~/Library/Application Support/QuickScope/data/
     Windows:  %APPDATA%/QuickScope/data/
```

The Electron main process (`electron/main.js`) picks a free port, starts the
backend with `QUICKSCOPE_DATA_DIR` and `QUICKSCOPE_PORT` env vars, waits for
`/api/health` to answer as QuickScope, then loads the built Vite bundle in a `BrowserWindow`.
A preload script injects `window.__QUICKSCOPE_BACKEND__` so the renderer's
`api.ts` knows where to send requests.

**Team sync.** The backend stores the sync token in the operating system's credential store through `keyring` (macOS Keychain, Windows Credential Locker, or Secret Service). PyInstaller cannot see which `keyring` backend is chosen at run time, so the spec collects `keyring.backends`. On a machine with no credential store the token falls back to a `0600` file in the data folder. The Electron shell passes its version to the backend as `QUICKSCOPE_VERSION` so an old build can be told to update. After changing the spec, smoke-test the frozen backend from `cwd=/` with an old-style data folder: `/api/health` answers, `/api/sessions` rows have `sha256` and `sync_state`, and `/api/sync/status` reports `configured: false`.

## Local build (test before shipping)

Prerequisites: Python 3.12, Node 20.

Desktop installers **do not** bundle the MatLabXRK DLL. End users on every platform parse
with **libxrk** (same as macOS/Linux today). For local dev on Windows you may still place
`MatLabXRK-2017-64-ReleaseU.dll` in `backend/vendor/` and use `./start.ps1 -Dll` — that
does not affect `npm run dist:*` output.

```bash
npm ci
pip install -r backend/requirements.txt pyinstaller

# One-shot: build frontend + freeze backend + make installer for your OS
npm run dist
```

Output lands in `release/`. Test the built app by double-clicking the `.dmg` /
`.exe` (or running the unpacked app in `release/mac-arm64/QuickScope.app`).

### Platform-specific shortcuts

```bash
npm run dist:mac     # DMGs for arm64 + x64 (cross-arch PyInstaller needs Rosetta)
npm run dist:win     # Only works on Windows
```

Cross-platform limitation: you cannot build a Windows installer from a Mac
(and vice-versa). Use GitHub Actions — it runs all three platforms in parallel.

## Releasing (via GitHub Actions)

The release pipeline in `.github/workflows/release.yml` is manual-only. It
builds installers for Windows x64, macOS (arm64 + Intel), and Linux (x64 +
arm64) on native runners and publishes them to a GitHub Release.

### Cut a new release

1. Bump `"version"` in `package.json` (e.g. `1.0.2`), commit, and push to `main`.
2. Go to **Actions → Release → Run workflow**, pick the branch, and optionally
   tick **pre-release**.

The workflow creates tag `v<version>` on that commit and publishes a Release
with every installer attached and notes generated from the commit log. If the
tag already exists, the run fails right away — bump the version and rerun.

Release assets never expire, so users can always download installers from the
repo's **Releases** page.

## Code signing & notarization (optional, recommended for Mac)

By default both Mac and Windows builds are **unsigned**. Users see a one-time
security warning they can click through. That's fine for a small user base.

To eliminate the Mac warning, set up signing + notarization with your Apple
Developer account ($99/yr):

### One-time setup

1. **Apple Developer Portal** → Certificates → create a new
   **Developer ID Application** certificate. Download the `.cer`.
2. In Keychain Access, export it as a `.p12` with a password.
3. Base64-encode it: `base64 -i DeveloperID.p12 | pbcopy`.
4. **App Store Connect** → Users and Access → Integrations → create an
   **API Key** with "Developer" role. Download the `.p8` (one-time download).
5. Note the **Key ID**, **Issuer ID**, and **Team ID** shown on that page.

### GitHub repository secrets

In your repo → Settings → Secrets and variables → Actions, add:

| Secret | Value |
|---|---|
| `MAC_CERT_P12_BASE64` | Base64 output from step 3 |
| `MAC_CERT_PASSWORD` | The `.p12` export password |
| `APPLE_API_KEY_CONTENT` | Contents of the `.p8` file (full text, including BEGIN/END lines) |
| `APPLE_API_KEY_ID` | Key ID from App Store Connect |
| `APPLE_API_KEY_ISSUER` | Issuer ID from App Store Connect |
| `APPLE_TEAM_ID` | Your 10-character team ID |

### Enable notarization

In `package.json`, change `"notarize": false` to:

```json
"notarize": {
  "teamId": "YOUR_TEAM_ID"
}
```

The next tag push will produce signed + notarized builds. Notarization adds
2–15 minutes to the Mac job — Apple's server scans for malware and returns a
ticket that electron-builder staples to the DMG.

### Windows code signing (skip for now)

Would cost $200-400/yr for an OV/EV cert. Not worth it for a small user base
— the one-time SmartScreen warning is acceptable. Skip unless many users
complain.

## Common issues

**"Backend did not start within timeout"** — open the log at
`~/Library/Application Support/QuickScope/backend.log` (Mac) or
`%APPDATA%/QuickScope/backend.log` (Windows) to see the Python traceback.
Usually a missing hidden-import — add it to `backend/quickscope-backend.spec`.

**"damaged and can't be opened" on Mac** — build is unsigned and downloaded
via browser (quarantine flag set). Fix: `xattr -d com.apple.quarantine
/Applications/QuickScope.app`. The permanent fix is notarization (above).

**"Bundle too large"** — pandas alone is ~80MB. Drop it by inlining the
couple of `df.to_pandas()` calls in `backend/state.py` with direct PyArrow
access. Deferred to a future change.
