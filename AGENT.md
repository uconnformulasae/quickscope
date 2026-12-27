# QuickScope — Agent Guide

## What this is

QuickScope is a racing telemetry analysis tool for AiM XRK log files. It has a Python backend that parses files using the **AiM Race Studio 3 DLL** (primary, Windows) with **libxrk** as fallback, and a React frontend that renders channel data on a custom HTML5 Canvas chart engine.

It is a local-only single-user app. The backend keeps the last few parsed sessions in an in-memory LRU (`services/session_cache.py`, `MAX_ENTRIES`). There is no database and no multi-user support; authentication is a single per-launch token (`backend/auth.py`).

## Folder map

| Path | What's in it |
|------|--------------|
| `start.sh`, `start.ps1` | Dev entry points: install deps if needed, start the backend (port 8000) and Vite (port 5173) |
| `backend/main.py` | FastAPI app: middleware, startup, `/api/health`, includes the routers |
| `backend/routes/` | HTTP and WebSocket endpoints: `sessions.py`, `analysis.py`, `settings.py`, `live.py`, `live_layouts.py` |
| `backend/parsers/` | XRK parsing: `aim_dll.py` (AiM DLL, Windows), the libxrk path with `libxrk_fixup.py`, `log_adapter.py`, `parse_gate.py` |
| `backend/services/` | Session and settings stores, lap detection, CSV export, GPS preview, derived channels, the AiM WiFi client (`aim_*`) |
| `backend/state.py`, `config.py`, `origins.py`, `auth.py`, `sanitize.py`, `entry.py` | In-memory session state, data dir, local-only middleware, the API token, input validation, PyInstaller entry point |
| `client/src/App.tsx` | Root component, view routing |
| `client/src/lib/` | `api.ts`, the `useXRKStore.ts` store, `cursorStore.ts`, chart drawing (`chart-draw.ts`, `chart-cursors.ts`, `chart-export.ts`), `formula-engine.ts`, `units.ts`, `xrk-parser.ts` (types only) |
| `client/src/components/` | `TelemetryChart.tsx`, `AnalysisPanel.tsx`, `ChannelSidebar.tsx`, `SessionBrowser.tsx`, `LiveView.tsx`, `GPSMapView.tsx`, dialogs; subfolders `analysis/`, `live/`, `settings/`, `formula/` |
| `electron/` | Desktop shell: `main.cjs` spawns the frozen backend and serves the UI from `app://quickscope`; `preload.cjs` |
| `tests/` | pytest suite (`fake_aim_device.py` stands in for the logger) and `fixtures/` |
| `docs/` | Packaging, CI, AiM device and reverse-engineered protocol notes |
| `scripts/` | Capture extraction, DLL validation, `afterPack.cjs` (ad-hoc macOS signing) |

## Data flow

1. User clicks **Load File** → browser file picker → file uploaded via `POST /api/upload`
2. Backend parses via `parsers.parse_xrk()` (AiM DLL on Windows when available, else libxrk), stores in memory, returns metadata + channel list
3. Frontend builds a skeleton `XRKSession` object (channels defined but no sample data yet)
4. When a channel is activated (clicked in sidebar), `GET /api/data?channels=Name` fetches its samples
5. Sample data (`{timestamps: ms[], values: float[]}`) is stored in `session.samples` Map
6. Canvas chart reads from `session.samples` and renders on every `requestAnimationFrame`
7. Derived channels compute from other channels' fetched samples: formulas in the browser, `python` scripts on the backend

## Backend API (backend/routes/)

All endpoints prefixed with `/api/`. The backend keeps one *active* session (the last one loaded); `/api/channels`, `/api/data`, `/api/laps` and `/api/gps` also take `session_id=<id>`, which the UI always sends, so each window reads the session it is showing rather than whichever was loaded last.

| Endpoint | Method | Purpose |
|----------|--------|---------|
| `/api/upload` | POST | Upload .xrk file, parse, return metadata + channel list |
| `/api/channels` | GET | Channel list with units, sample counts |
| `/api/data?channels=A,B,C` | GET | Timestamps + values for named channels |
| `/api/laps` | GET | Lap timing data |
| `/api/gps` | GET | GPS lat/lon/speed (filtered for valid fixes) |
| `/api/export?channels=A,B` | GET | CSV download with interpolated timebase |
| `/api/derived/evaluate` | POST | Run a derived channel's Python script against supplied samples (`services/derived_eval.py`) |
| `/api/health` | GET | `{"app": "quickscope"}`; the Electron shell waits for this before opening the window |

`parse_xrk()` returns a `LogFile` with channels as a `dict[str, pyarrow.Table]` where each table has columns `timecodes` (int64 ms) and the channel value column. Metadata is a plain dict. Laps is a PyArrow table with `num`, `start_time`, `end_time`.

**Parser selection:** On Windows, QuickScope tries the official AiM `MatLabXRK` DLL first (`backend/vendor/MatLabXRK-2017-64-ReleaseU.dll` or `AIM_XRK_DLL`). If the DLL is missing or fails, it falls back to libxrk. Mac/Linux always use libxrk. Override via start-script flags (`./start.ps1 -Libxrk` / `-Dll`, or `./start.sh --libxrk` / `--dll`) or env `QUICKSCOPE_PARSER=libxrk|aim_dll`.

**Pulling from the logger:** the logger reuses file names once its memory is cleared. A pulled file whose name matches a local file of a different size is stored beside it with a `_2`, `_3` ... suffix (`aim_connector.pull_target_path`); the local session is never replaced or deleted.

GPS timecodes are session time, the same clock as every other channel: libxrk's wall-clock GPS timecodes are rebased once at parse time (`parsers/libxrk_fixup.py`), and `/api/gps` and GPS lap detection return them as-is, so the map cursor and GPS-detected laps line up with the chart even when GPS gets its first fix late.

**Local only:** `origins.LocalOnlyMiddleware` rejects any request whose `Host` is not this machine or whose `Origin` is not one of the exact UI origins (the Vite ports, the backend's own port, `app://quickscope`). `Origin: null` is deliberately not trusted, and nor is a no-Origin request the browser labelled `Sec-Fetch-Site: cross-site`. Set `QUICKSCOPE_ALLOWED_HOSTS` (comma-separated hostnames/IPs) to serve other machines.

**API token:** `auth.TokenMiddleware` requires `QUICKSCOPE_API_TOKEN` in the `X-QuickScope-Token` header on every `/api` call when one is configured; the live WebSocket carries it as a subprotocol, since browsers cannot set headers on a handshake. Electron makes a token per launch, passes it to the backend in the environment, and checks the backend knows it by sending `/api/health?nonce=` and verifying the HMAC. With no token the API answers only clients that reached it over loopback, which is why `npm run dev` and the tests need no setup.

## Frontend key patterns

### State management

`useXRKStore.ts` uses a single `useState<AppState>()` hook. All state mutations go through `useCallback` setters. Transient state (cursor position, zoom range, drag state) lives in `useRef` inside `TelemetryChart` to avoid React re-renders on every mouse move. The chart cursor time is shared through `lib/cursorStore.ts` (a small subscribe-able store returned by the hook as `cursorStore`), not `AppState`, so only the GPS marker re-renders as the mouse moves.

**Session changes:** the store keeps one session generation counter. Async work captures it (`getSessionGeneration()` / `beginSessionChange()`) and checks `isCurrentSession()` after every `await`; channel indices are reused between sessions, so a late result must never be written into the session now on screen.

**`TimeRange` uses milliseconds.** Fields are named `startMs`/`endMs`. Timestamps in `ChannelSample` are also milliseconds. The chart converts to seconds internally for display.

### Canvas chart engine (TelemetryChart.tsx)

This is the most complex component. Key design:

- **Single `<canvas>`** renders all channel strips in one `requestAnimationFrame` loop
- **No third-party charting library** — pure Canvas2D drawing
- **Strip layout**: each channel gets a vertical strip, height = `max(140px, available / numChannels)`
- **Rendering**: Min-max per-pixel optimization for large datasets; no data reduction — every visible data point is rendered accurately
- **Zoom**: scroll wheel with graduated intensity (`Math.exp(deltaY * 0.0008)`)
- **Pan**: mouse drag shifts xRange
- **Touch**: pinch-to-zoom + single-finger pan
- **Cursor**: `hoverXRef` always tracks mouse; `cursorXRef`/`cursor2XRef` for placed cursors
- **Delta mode**: two placed cursors with shaded region and Δ panel
- **Min/max markers**: min and max of the visible window, computed in `chart-draw.ts` and kept in the per-series frame cache (`ChartFrameCache`) until the zoom or the data changes

**Performance rules:**
- Never call `setState` from mouse/touch handlers — only set refs + `needsDrawRef.current = true`. Values a React child needs while the mouse moves (the cursor time, the delta cursor pair) go through a `ValueStore` from `lib/cursorStore.ts` that the child subscribes to
- `onViewRangeChange` is debounced at 100ms
- Min-max trace reduces draw calls for dense data without dropping visible information
- `requestAnimationFrame` loop only draws when `needsDrawRef.current` is set

### Derived channels

A derived channel is either a `formula` or a `python` script (`DerivedChannel.mode`). Formulas evaluate in the browser; Python scripts POST to `/api/derived/evaluate` and run on the backend through the restricted evaluator in `services/derived_eval.py`.

The formula engine in `formula-engine.ts` is a recursive-descent parser supporting:
- Operators: `+`, `-`, `*`, `/`, `^` (right-associative)
- Functions: the `FUNCTIONS` registry in `formula-engine.ts`; `FUNCTION_HELP` derives the picker and autocomplete list from it
- Channel names as variables (auto-resolved to sample arrays)
- Cross-channel interpolation for different sample rates

Derived channel samples live in `derivedSamplesMap`, separate from `session.samples`. Read both through `resolveChannel` / `resolveSamples` in `lib/resolve-channel.ts` rather than indexing the two maps yourself.

### Live view (components/LiveView.tsx + components/live/)

The live dashboard always renders, connected or not; the header pill and a slim banner carry connection state, and the last snapshot stays on screen (dimmed) after a disconnect.

- **Layouts are data, not components.** `live/layout-schema.ts` defines `LiveLayout` (widgets + react-grid-layout positions) and `validateLayout`, which everything loaded from disk or imported goes through. `live/default-layouts.ts` holds the read-only built-in EV and IC layouts; editing one saves a copy.
- **Rendering:** `LiveDashboard.tsx` places widgets on a 12-column `react-grid-layout` grid (single stacked column below 768 px); `WidgetRenderer.tsx` draws one widget. Widget types: `stats`, `bars`, `boolGroup`, `gForce`, `otherChannels`, `streamHealth`, `note`. A channel can be a formula (formula-engine syntax, evaluated per snapshot).
- **Selection:** `useLiveLayouts.ts` — offline shows the last-used layout; on connect it switches to that car's last-used layout (`vehicleKind(device.vehicle)`) unless a layout is pinned. Rules are pure functions in `layout-schema.ts`.
- **Persistence:** user layouts + selection in `backend/data/live_layouts.json` (`services/live_layout_store.py`); channels each car has sent in `backend/data/live_channels.json` (`services/live_channel_cache.py`, written from the live WS route) so the editor's channel picker works offline. Routes: `GET /api/live/layouts`, `PUT|DELETE /api/live/layouts/{id}`, `PUT /api/live/layout-selection`, `GET /api/live/channels?vehicle=ev|ic`.
- Layouts export/import as `*.qslayout.json` for sharing between laptops.

## Common tasks

### Adding a new API endpoint

1. Add the route to the matching router in `backend/routes/` (a new router also needs `app.include_router` in `backend/main.py`)
2. Add the fetch function in `client/src/lib/api.ts`
3. Wire it through `App.tsx` or the relevant component

### Adding a new analysis tab

1. Add the tab ID to `AnalysisTab` type in `useXRKStore.ts`
2. Add entry to `TABS` array in `AnalysisPanel.tsx`
3. Create the tab component under `components/analysis/`
4. Pass required props from the `AnalysisPanel` render

### Adding a new channel property from libxrk

1. Extract it in `backend/state.py` using `ChannelMetadata.from_field(field)` — available fields: `units`, `dec_pts`, `interpolate`, `function`, `source_type`, `source_channel_id`, `device_tag`, `cal_value_1`, `cal_value_2`, `display_range_min`, `display_range_max`
2. Include it in the `/api/channels` or `/api/upload` response
3. Add the field to `ChannelDef` interface in `xrk-parser.ts`
4. Map it in `App.tsx` where the upload response is processed into channel definitions

### Modifying the chart drawing

The `draw` callback in `TelemetryChart.tsx` clears the canvas and calls the drawing functions in `lib/chart-draw.ts` and `lib/chart-cursors.ts`:
1. `drawStrips`: for each strip, grid → lap markers → line trace → min/max markers → Y-axis → channel label → separator
2. `drawOverlayLegend`, `drawCompareLegend`
3. `drawXAxis`: bottom X-axis
4. `drawCursors`: hover line, placed cursors, delta region and panel

To add a new overlay (e.g., annotations), draw it after `drawCursors`.

## Build & run

```bash
# Development (both servers with hot reload)
./start.sh

# Frontend only
npm run dev

# Backend only
cd backend && python3 -m uvicorn main:app --port 8000 --reload

# Production build (frontend)
npm run build
# Output in dist/public/
```

### Tests

```bash
# Whole Python suite, split across cores (~25 s instead of ~65 s); `npm test`
# runs the same minus the libxrk-marked tests
python -m pytest -m "not dll" -n auto --dist loadfile

# One file or one test: plain pytest is faster
python -m pytest tests/test_sanitize.py

# Frontend
npm run test:client
```

`--dist loadfile` keeps each file's tests in one worker. Use it rather than
xdist's default `--dist load`, which splits a file across workers and measured
slower here (36 s vs 25 s). The flag is deliberately not in `pytest.ini`
addopts: with `loadfile` a single-file run gets no parallelism but still pays
for spawning a worker per core, which doubles its wall time.

## Dependencies

### Python (backend/requirements.txt)
- `libxrk` — fallback XRK/XRZ parser (Cython, requires Python 3.10+)
- AiM `MatLabXRK-2017-64-ReleaseU.dll` — primary parser on Windows (proprietary; see `backend/vendor/README.md`)
- `fastapi` + `uvicorn` — HTTP server
- `python-multipart` — file upload handling
- `pyarrow` — channel tables returned by `parse_xrk()`
- `numpy` — sample arrays, derived-channel evaluation

### Node (package.json)
- React 18 + Vite 7 + TypeScript
- Tailwind CSS 4
- Leaflet for the GPS map
- lucide-react for icons
- react-grid-layout for the live dashboard grid
- plotly.js-dist-min for the histogram and X/Y analysis tabs (`analysis/usePlotlyChart.ts`); the strip chart is custom Canvas
- No state management library (custom hook)

## Known limitations

- One session on screen per window (`AppState.session`); loading a file replaces it, though the backend keeps the previous parses cached
- GPS data quality depends on GPS fix; primary DLL path uses AiM's GPS computations, fallback libxrk derives lat/lon from ECEF
- Derived channels recompute from scratch each time (no incremental updates)
- Export CSV interpolates all channels to the highest-rate channel's timebase, which can produce very large files

## Gotchas

- `sessions.json` `local_path` values can be stale absolute paths from another OS. Find session files through `session_store.resolve_session_path` (or `repair_session_path`, which also rewrites the stale index entry), never by reading `local_path`.
- AiM file dates are US month/day. `state.parse_recorded_at` is month-first by default and day-first only for device timestamps (`day_first=True`). Don't flip the default.
- CAN-decoded `Torque_Feedback` and `LVCU_Torque_Req` wrap to ~6553 (uint16/10) when negative (regen); use `Torque_Command`, `MCU_DC_Current` or `Pack_Current` for the regen sign. `Motor_Temp` is ×10 (275 = 27.5 °C).
- `docs/protocol/captures/parse_aim_stream.py` mislabels client and device frames in the Live 2 captures; `docs/protocol/captures/analysis/lib_frames.py` has the corrected logic.

## Style conventions

- Dark theme by default (a light theme and `ThemeToggle` also exist) — background `#0d0e14`, text `#8b93a8`, accent blue `#4361ee`, accent orange `#f77f00`
- Monospace font: JetBrains Mono (for data values, axis labels)
- UI font: DM Sans (for labels, buttons, headings)
- All new components should use Tailwind classes, not inline styles (except Canvas drawing)
- Dialogs use `components/Modal.tsx` for the scrim, panel and close behaviour; unit factors live only in `lib/units.ts`; time lookups use `lib/binary-search.ts`
- Icons from `lucide-react` only
- File naming: PascalCase for components, camelCase for lib files
