# QuickScope — Agent Guide

## What this is

QuickScope is a racing telemetry analysis tool for AiM XRK log files. It has a Python backend that parses files using the **AiM Race Studio 3 DLL** (primary, Windows) with **libxrk** as fallback, and a React frontend that renders channel data on a custom HTML5 Canvas chart engine.

It is a local-only single-user app. The backend holds one parsed session in memory. There is no database, no auth, no multi-user support.

## Architecture

```
start.sh                    ← Single entry point, starts both servers
├── backend/main.py         ← FastAPI + XRK parsers (port 8000)
│   └── parsers/            ← aim_dll (primary) + libxrk (fallback)
└── client/                 ← React + Vite + Tailwind (port 5173)
    └── src/
        ├── App.tsx                     ← Root component, wires everything
        ├── lib/
        │   ├── api.ts                  ← HTTP client for backend API
        │   ├── useXRKStore.ts          ← Global state (useState hook, not Redux/Zustand)
        │   ├── xrk-parser.ts           ← Type interfaces + helpers ONLY (no parsing)
        │   └── formula-engine.ts       ← Derived channel expression evaluator
        └── components/
            ├── TelemetryChart.tsx       ← Canvas chart engine (1256 lines, most complex file)
            ├── AnalysisPanel.tsx        ← Stats, Laps, Histogram, XY Plot, GPS tabs
            ├── ChannelSidebar.tsx       ← Channel list with search/filter
            ├── SessionHeader.tsx        ← Top bar with metadata + file loader
            ├── DerivedChannelDialog.tsx ← Create/edit computed channels
            ├── ExportDialog.tsx         ← CSV export with channel selection
            └── GPSMapView.tsx           ← Leaflet map (in AnalysisPanel GPS tab)
```

## Data flow

1. User clicks **Load File** → browser file picker → file uploaded via `POST /api/upload`
2. Backend parses via `parsers.parse_xrk()` (AiM DLL on Windows when available, else libxrk), stores in memory, returns metadata + channel list
3. Frontend builds a skeleton `XRKSession` object (channels defined but no sample data yet)
4. When a channel is activated (clicked in sidebar), `GET /api/data?channels=Name` fetches its samples
5. Sample data (`{timestamps: ms[], values: float[]}`) is stored in `session.samples` Map
6. Canvas chart reads from `session.samples` and renders on every `requestAnimationFrame`
7. Derived channels compute client-side using fetched data from other channels

## Backend API (backend/main.py)

All endpoints prefixed with `/api/`. The backend keeps one *active* session (the last one loaded); `/api/channels`, `/api/data`, `/api/laps` and `/api/gps` also take `session_id=<id>`, which the UI always sends, so each window reads the session it is showing rather than whichever was loaded last.

| Endpoint | Method | Purpose |
|----------|--------|---------|
| `/api/upload` | POST | Upload .xrk file, parse, return metadata + channel list |
| `/api/channels` | GET | Channel list with units, sample counts |
| `/api/data?channels=A,B,C` | GET | Timestamps + values for named channels |
| `/api/laps` | GET | Lap timing data |
| `/api/gps` | GET | GPS lat/lon/speed (filtered for valid fixes) |
| `/api/export?channels=A,B` | GET | CSV download with interpolated timebase |
| `/api/health` | GET | `{"app": "quickscope"}`; the Electron shell waits for this before opening the window |

`parse_xrk()` returns a `LogFile` with channels as a `dict[str, pyarrow.Table]` where each table has columns `timecodes` (int64 ms) and the channel value column. Metadata is a plain dict. Laps is a PyArrow table with `num`, `start_time`, `end_time`.

**Parser selection:** On Windows, QuickScope tries the official AiM `MatLabXRK` DLL first (`backend/vendor/MatLabXRK-2017-64-ReleaseU.dll` or `AIM_XRK_DLL`). If the DLL is missing or fails, it falls back to libxrk. Mac/Linux always use libxrk. Override via start-script flags (`./start.ps1 -Libxrk` / `-Dll`, or `./start.sh --libxrk` / `--dll`) or env `QUICKSCOPE_PARSER=libxrk|aim_dll`.

**Pulling from the logger:** the logger reuses file names once its memory is cleared. A pulled file whose name matches a local file of a different size is stored beside it with a `_2`, `_3` ... suffix (`aim_connector.pull_target_path`); the local session is never replaced or deleted.

GPS timecodes are session time, the same clock as every other channel: libxrk's wall-clock GPS timecodes are rebased once at parse time (`parsers/libxrk_fixup.py`), and `/api/gps` and GPS lap detection return them as-is, so the map cursor and GPS-detected laps line up with the chart even when GPS gets its first fix late.

**Team sync (optional):** a team server (`server/`, its own package, never imported by `backend/`) holds one shared library. A session's identity is the SHA-256 of its file. Each `sessions.json` row carries `sha256`, `remote_rev` (the server revision it last matched, null if the server never saw it), `dirty` (synced fields edited here and not yet pushed), `upload_requested` and `pending_delete`; the state shown in the UI (`local_only`, `queued`, `synced`, `edited`, `on_server`, `missing`, `deleting`) is **derived** by `services/sync_index.derive_sync_state`, never stored. Never reuse the keys `remote_id` / `sync_status` (`migrate_legacy_entries` deletes them). The loop (`services/sync_loop.py`) pulls changes by server revision, then pushes: **uploads are manual** (only rows with `upload_requested`), then edits, then team deletes. There are two deletes: `DELETE /api/sessions/{id}` is *remove from this laptop* (local only; a session the server has stays listed as On server), and `POST /api/sessions/{id}/delete-for-team` is admin-only and never touches any laptop's file. Sync is off until `sync_server_url` is set in Settings and the user signs in with GitHub; the API token lives in the OS keychain (`services/token_store.py`), never in `settings.json`, and the frontend never sees it.

**Local only:** `origins.LocalOnlyMiddleware` rejects any request whose `Host` is not this machine or whose `Origin` is not the local UI. Set `QUICKSCOPE_ALLOWED_HOSTS` (comma-separated hostnames/IPs) to serve other machines.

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

Users can create computed channels using math expressions (`Spd1 * 0.621371`) or JavaScript code. The formula engine in `formula-engine.ts` is a recursive-descent parser supporting:
- Operators: `+`, `-`, `*`, `/`, `^` (right-associative)
- Functions: `abs`, `sqrt`, `sin`, `cos`, `diff`, `smooth`, `delay`
- Channel names as variables (auto-resolved to sample arrays)
- Cross-channel interpolation for different sample rates

Derived channel data lives in `derivedSamplesMap` (separate from `session.samples`). Both the chart and analysis panel check both maps when resolving channel data.

### Live view (components/LiveView.tsx + components/live/)

The live dashboard always renders, connected or not; the header pill and a slim banner carry connection state, and the last snapshot stays on screen (dimmed) after a disconnect.

- **Layouts are data, not components.** `live/layout-schema.ts` defines `LiveLayout` (widgets + react-grid-layout positions) and `validateLayout`, which everything loaded from disk or imported goes through. `live/default-layouts.ts` holds the read-only built-in EV and IC layouts; editing one saves a copy.
- **Rendering:** `LiveDashboard.tsx` places widgets on a 12-column `react-grid-layout` grid (single stacked column below 768 px); `WidgetRenderer.tsx` draws one widget. Widget types: `stats`, `bars`, `boolGroup`, `gForce`, `otherChannels`, `streamHealth`, `note`. A channel can be a formula (formula-engine syntax, evaluated per snapshot).
- **Selection:** `useLiveLayouts.ts` — offline shows the last-used layout; on connect it switches to that car's last-used layout (`vehicleKind(device.vehicle)`) unless a layout is pinned. Rules are pure functions in `layout-schema.ts`.
- **Persistence:** user layouts + selection in `backend/data/live_layouts.json` (`services/live_layout_store.py`); channels each car has sent in `backend/data/live_channels.json` (`services/live_channel_cache.py`, written from the live WS route) so the editor's channel picker works offline. Routes: `GET /api/live/layouts`, `PUT|DELETE /api/live/layouts/{id}`, `PUT /api/live/layout-selection`, `GET /api/live/channels?vehicle=ev|ic`.
- Layouts export/import as `*.qslayout.json` for sharing between laptops.

## Common tasks

### Adding a new API endpoint

1. Add the route in `backend/main.py`
2. Add the fetch function in `client/src/lib/api.ts`
3. Wire it through `App.tsx` or the relevant component

### Adding a new analysis tab

1. Add the tab ID to `AnalysisTab` type in `useXRKStore.ts`
2. Add entry to `TABS` array in `AnalysisPanel.tsx`
3. Create the tab component in the same file
4. Pass required props from the `AnalysisPanel` render

### Adding a new channel property from libxrk

1. Extract it in `backend/main.py` using `ChannelMetadata.from_field(field)` — available fields: `units`, `dec_pts`, `interpolate`, `function`, `source_type`, `source_channel_id`, `device_tag`, `cal_value_1`, `cal_value_2`, `display_range_min`, `display_range_max`
2. Include it in the `/api/channels` or `/api/upload` response
3. Add the field to `ChannelDef` interface in `xrk-parser.ts`
4. Map it in `App.tsx` where the upload response is processed into channel definitions

### Modifying the chart drawing

All drawing is in the `draw` callback inside `TelemetryChart.tsx`. The pipeline is:
1. Clear canvas
2. For each strip: grid → lap markers → line trace → min/max markers → Y-axis → channel label → separator
3. Bottom X-axis
4. Cursor overlays (hover line, placed cursors, delta region)
5. Delta panel

To add a new overlay (e.g., annotations), add drawing code after the cursor section.

## Build & run

```bash
# Development (both servers with hot reload)
./start.sh

# Frontend only
cd client && npm run dev

# Backend only
cd backend && python3 -m uvicorn main:app --port 8000 --reload

# Production build (frontend)
npm run build
# Output in dist/public/
```

## Dependencies

### Python (backend/requirements.txt)
- `libxrk` — fallback XRK/XRZ parser (Cython, requires Python 3.10+)
- AiM `MatLabXRK-2017-64-ReleaseU.dll` — primary parser on Windows (proprietary; see `backend/vendor/README.md`)
- `fastapi` + `uvicorn` — HTTP server
- `python-multipart` — file upload handling

### Node (package.json)
- React 18 + Vite 7 + TypeScript
- Tailwind CSS 3 + shadcn/ui components
- lucide-react for icons
- react-grid-layout for the live dashboard grid
- No charting library (custom Canvas)
- No state management library (custom hook)

### CDN-loaded (by GPSMapView at runtime)
- Leaflet 1.9.4 (map tiles + polyline rendering)

## Known limitations

- Single file at a time — loading a new file replaces the current session
- GPS data quality depends on GPS fix; primary DLL path uses AiM's GPS computations, fallback libxrk derives lat/lon from ECEF
- Derived channels recompute from scratch each time (no incremental updates)
- Export CSV interpolates all channels to the highest-rate channel's timebase, which can produce very large files

## Style conventions

- Dark theme only — background `#0d0e14`, text `#8b93a8`, accent blue `#4361ee`, accent orange `#f77f00`
- Monospace font: JetBrains Mono (for data values, axis labels)
- UI font: DM Sans (for labels, buttons, headings)
- All new components should use Tailwind classes, not inline styles (except Canvas drawing)
- Dialogs use `components/Modal.tsx` for the scrim, panel and close behaviour; unit factors live only in `lib/units.ts`; time lookups use `lib/binary-search.ts`
- Icons from `lucide-react` only
- File naming: PascalCase for components, camelCase for lib files
