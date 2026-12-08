# QuickScope

Racing telemetry analysis tool for AiM data logger files. Visualize, compare, and export channel data from `.xrk` and `.xrz` session files.

Built for UConn Formula SAE Electric.

## Features

- Custom canvas-based chart engine with multi-channel strip view
- Zoom, pan, and cursor inspection with value readouts
- Delta mode for comparing two points in time
- Derived channels via math formulas or JavaScript expressions
- Lap analysis, histograms, XY scatter plots, GPS track map
- CSV export with cross-channel interpolation
- Session management with local persistence
- Direct AiM device connectivity over WiFi (macOS and Windows)
- Live dashboard with customizable, shareable layouts (separate EV / IC setups), viewable offline

## Architecture

- **Frontend**: React 18 + TypeScript + Vite + Tailwind CSS (port 5173)
- **Backend**: Python FastAPI + AiM DLL (primary on Windows) / libxrk (fallback) (port 8000)

The backend parses `.xrk`/`.xrz` files using the official AiM MatLabXRK DLL when available (Windows), falling back to [libxrk](https://pypi.org/project/libxrk/) on other platforms or if the DLL is missing. See `backend/vendor/README.md` for Windows dev setup.

Sessions are persisted locally in `backend/data/sessions.json` with raw files cached in `backend/data/sessions/`.

## Install (for end users)

Download the latest installer from the [Releases page](../../releases/latest):

- **macOS (Apple Silicon)** — `QuickScope-mac-arm64.dmg`
- **macOS (Intel)** — `QuickScope-mac-x64.dmg`
- **Windows (x64)** — `QuickScope-windows-x64.exe`
- **Linux (x64 / ARM)** — `QuickScope-linux-x64.AppImage` / `QuickScope-linux-arm64.AppImage`

Double-click to install. No Python or Node required. On first launch:
- **Windows**: may show a SmartScreen warning (click **More info → Run anyway**).
- **macOS**: unsigned builds are blocked by Gatekeeper on first launch. To open via GUI:
  1. Double-click `QuickScope.app` once (macOS shows an unverified developer dialog; click **Done**).
  2. Open **System Settings → Privacy & Security**, scroll to **Security**, and click **Open Anyway**.
  3. Enter your password/Touch ID and confirm **Open**.
  *(Alternatively, run `xattr -cr /Applications/QuickScope.app` in Terminal).*

See [docs/PACKAGING.md](docs/PACKAGING.md) for the release/signing workflow.

## Quick Start (for contributors)

```bash
./start.sh
```

This installs dependencies (if needed) and starts both servers. Open `http://localhost:5173`.

### Docker (cross-platform dev)

Consistent libxrk environment on Mac, Windows, and Linux:

```bash
docker compose up --build
```

Open `http://localhost:5173` (frontend) and `http://localhost:8000` (backend API).

Docker mounts `backend/data` into the container, so sessions and settings are shared with native `./start.sh` / `./start.ps1`.

For hot reload with source bind-mounts:

```bash
docker compose -f docker-compose.yml -f docker-compose.dev.yml up --build
```

Docker always uses the **libxrk** parser (`QUICKSCOPE_PARSER=libxrk`). The AiM DLL cannot run inside Linux containers. For DLL testing on Windows, use the native start scripts below.

CI uses the same backend image for libxrk regression. Parser fixture downloads require a one-time `fixtures-v1` release — see [docs/CI.md](docs/CI.md).

**Parser flags** (native start scripts, optional):

```bash
./start.sh              # auto: DLL on Windows when available, else libxrk
./start.sh --libxrk     # force libxrk
./start.sh --dll        # force AiM DLL (Windows)
```

**Windows:** same flags via PowerShell: `./start.ps1`, `./start.ps1 -Libxrk`, `./start.ps1 -Dll`.

**Windows contributors:** place `MatLabXRK-2017-64-ReleaseU.dll` in `backend/vendor/` for the primary parser (see `backend/vendor/README.md`). Without it, libxrk is used automatically.

### Testing

```powershell
npm run test          # backend: unit + API + end-to-end (no DLL, no libxrk fixtures)
npm run test:client   # frontend unit tests (vitest)
npm run test:dll      # DLL vs Race Studio CSV (Windows + fixtures)
npm run test:libxrk   # libxrk fallback parser on XRK fixtures
npm run check         # TypeScript only

# AiM download protocol + reassembly
.venv\Scripts\python.exe -m pytest tests/test_aim_download.py -v
```

Parser validation against a local XRK + Race Studio export:

```powershell
.venv\Scripts\python.exe scripts\validate_dll.py tests\fixtures
```

See [tests/fixtures/README.md](tests/fixtures/README.md) for fixture layout and [docs/CI.md](docs/CI.md) for GitHub Actions setup.

### Manual Start

```bash
# Backend
cd backend
pip install -r requirements.txt
python3 -m uvicorn main:app --host 127.0.0.1 --port 8000

# Frontend (separate terminal)
npm install
npm run dev
```

## Configuration

Click the gear icon in the session browser to configure:

- **AiM WiFi SSID** -- your AiM device's hotspot name
- **AiM Device IP** -- default `10.0.0.1`

Settings are stored in `backend/data/settings.json`.

Optional env overrides:

| Variable | Purpose |
|----------|---------|
| `QUICKSCOPE_DATA_DIR` | Override `backend/data` location |
| `QUICKSCOPE_PARSER` | `libxrk` or `aim_dll` (same as start-script flags) |
| `QUICKSCOPE_ALLOWED_HOSTS` | Comma-separated hostnames/IPs, besides this machine, that the backend and dev server answer to. Unset by default: QuickScope is local-only. To open it from another device, set this to the host machine's LAN address and bind to it (`--host 0.0.0.0`, `HOST=0.0.0.0 npm run dev`, or `QUICKSCOPE_BIND=0.0.0.0` for Docker). |
| `AIM_XRK_DLL` | Path to `MatLabXRK-2017-64-ReleaseU.dll` |

## Team sync (optional)

QuickScope can share sessions with your team through a sync server (see `server/README.md`). It is off by default. To try it locally: start Postgres with `docker compose -f server/compose.dev.yml up -d`, run the server as described in `server/README.md`, then in **Settings → Team sync** enter the server address (`https://…`, or `http://localhost:…` for development) and sign in with your UConn NetID (a browser window opens for UConn's login). Nothing is uploaded until you choose **Upload to team** on a session. Deploying the server is not covered here.

## AiM Device Connection

When connected to the AiM device's WiFi hotspot:

1. The green AiM indicator appears in the session browser header
2. Click **Pull from AiM** to browse sessions on the device
3. Select which sessions to download
4. Downloaded `.xrz` files are saved locally and added to the session browser

The connection uses the AiM binary TCP protocol (port 2000) with UDP discovery (port 36002). File downloads send **progress-encoded STCP micro-ACKs** (cumulative bytes received at each ~982 KB batch boundary), matching RaceStudio behavior captured in Wireshark. Live streaming still uses zero-byte micro-ACKs; see `docs/protocol/aim-live-protocol-deep-dive.md` vs download captures such as `116CaptureWireshark.pcapng`.

**Live view debugging:** logs under [`backend/data/logs/aim_live/`](backend/data/logs/aim_live/). Session pull and live view use different TCP handshakes after the same hello; attach `sessions/*_live.jsonl` if live Connect fails while pull works.

**macOS: UDP discovery times out with zero replies from every candidate IP** — you'll see `aim_discovery` log lines like `no reply from ['10.0.0.1', ...]` repeating forever with no other errors. Two independent causes produce this identical symptom, so check both:

1. **macOS Local Network privacy permission** — macOS silently drops local-subnet traffic from apps that haven't been granted access (no exception is raised; it just looks like a timeout). Fix: **System Settings → Privacy & Security → Local Network**, and enable the toggle for whichever process opens the sockets — typically **Terminal**/**iTerm** (dev mode, parent of the Python backend), **Python**, and **Google Chrome** (the frontend tab); for the packaged Electron build, look for **QuickScope** instead. Toggles may only appear after a connection attempt has been made once while on the AiM WiFi. If the toggle already shows enabled but still doesn't work, the TCC grant may be stale (e.g. after a venv/interpreter path change) — run `tccutil reset LocalNetwork` and re-grant from scratch.
2. **Wrong device IP guess** — discovery unicasts a probe to a short hardcoded list of common AiM hotspot IPs (`10.0.0.1`, `192.168.137.1`, `192.168.1.1`, `192.168.4.1`) before falling back to a real LAN broadcast. If your Mac's DHCP-assigned address/gateway on the AiM WiFi doesn't match one of the guesses, the unicast attempts always time out and only the broadcast fallback finds the device. Confirm with `ipconfig getifaddr en0` and `netstat -rn | grep default` while connected to the AiM hotspot — if the gateway isn't in the candidate list above, permission fixes alone won't help; the broadcast fallback (`services/aim_discovery.broadcast_probe`) is what saves you.

**Download troubleshooting**

- Each pull writes a JSONL trace to `backend/data/logs/aim_download/` (timestamp + filename). Use these logs to compare `extracted_bytes`, `batch_complete_ack`, and `ack_payload_bytes` against a known-good RaceStudio capture.
- List traces via API: `GET /api/aim/download/trace` (and `/api/aim/download/trace/{name}` for a single log).
- Run `pytest tests/test_aim_download.py` after protocol changes; includes a regression test against `116CaptureWireshark.pcapng` stream 38.
- Blocks carry **absolute** file offsets and are placed by offset; the device is ACKed only at batch boundaries. A pause of a second or two is the device's own TCP retransmit after WiFi loss — ACKing during it makes the device replay from that offset (this corrupted `QS_Pull_242`: truncated data with garbage appended, so channels like RPM were missing). The download now fails with `Incomplete download` rather than saving a partial file; look for `resume_ack_sent` / `replay_conflicts` in the trace.
- Device session list dates are preferred over embedded XRK metadata when indexing pulled sessions.

**Validated:** QuickScope pulls of multi-minute sessions (e.g. `a_0141`) match RaceStudio exports on core EV channels (pack voltage/current, RPM, torque, phase currents, throttle, brakes) when compared sample-for-sample.

## Project Structure

```
backend/
  main.py                  # FastAPI app -- session management + analysis endpoints
  services/
    session_store.py       # JSON-backed local session index
    settings_store.py      # Persistent settings
    aim_connector.py       # AiM device protocol (UDP discovery + TCP session list/download)
    aim_download_trace.py  # JSONL download traces for debugging truncated pulls

docs/protocol/             # Reverse-engineered AiM WiFi protocol notes + Wireshark analysis

client/src/
  App.tsx                  # Root -- view routing (session browser vs analysis)
  lib/
    api.ts                 # Backend API client
    useXRKStore.ts         # React state management
    xrk-parser.ts          # Types, downsampling, formatting helpers
    formula-engine.ts      # Derived channel expression evaluator
  components/
    SessionBrowser.tsx     # Session list, sync, upload, AiM pull
    TelemetryChart.tsx     # Canvas chart engine
    ChannelSidebar.tsx     # Channel picker
    AnalysisPanel.tsx      # Stats, laps, histogram, XY plot, GPS tabs
    AimSessionPicker.tsx   # AiM device session browser/downloader
    SettingsDialog.tsx     # AiM device configuration
    SessionHeader.tsx      # Top bar with metadata and controls
    DerivedChannelDialog.tsx  # Formula/JS expression editor
    ExportDialog.tsx       # CSV export channel selector
    GPSMapView.tsx         # Leaflet map with speed-colored track
```
