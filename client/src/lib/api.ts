/** Client for the QuickScope backend's HTTP and WebSocket API. */

import { ARRAYS_MEDIA_TYPE, decodeArrays, toNumbers, type DecodedArrays } from './binaryArrays';
import { filenameFromContentDisposition } from './contentDisposition';
import type { ChannelData, LapSource, SessionMetadata } from './xrk-parser';

export type { LapSource };

// In packaged Electron builds, preload.cjs injects window.__QUICKSCOPE_BACKEND__
// and window.__QUICKSCOPE_TOKEN__.
// In browser dev (`npm run dev`), fall back to the current hostname on port 8000.
declare global {
  interface Window {
    __QUICKSCOPE_BACKEND__?: string;
    __QUICKSCOPE_TOKEN__?: string;
  }
}

const isHttps = typeof window !== 'undefined' && window.location.protocol === 'https:';
/** Backend origin. The one place this is worked out; import it, don't rebuild it. */
export const API_BASE =
  (typeof window !== 'undefined' && window.__QUICKSCOPE_BACKEND__) ||
  `${isHttps ? 'https' : 'http'}://${typeof window !== 'undefined' ? window.location.hostname : 'localhost'}:8000`;

const TOKEN_HEADER = 'X-QuickScope-Token';
/** Named alongside the token in the WebSocket handshake; see backend/auth.py. */
const WS_SUBPROTOCOL = 'quickscope';
const TOKEN_STORAGE_KEY = 'quickscope.apiToken';

/** This launch's API token, when the backend was started with one.
 *
 * The desktop shell hands it to the preload. A browser reaching a LAN backend
 * gets it from a `#token=...` fragment, which browsers never send to a server:
 * it is moved straight into this tab's sessionStorage and out of the URL.
 */
function readToken(): string | null {
  if (typeof window === 'undefined') return null;
  if (window.__QUICKSCOPE_TOKEN__) return window.__QUICKSCOPE_TOKEN__;
  const fromFragment = new URLSearchParams(window.location.hash.slice(1)).get('token');
  if (fromFragment) {
    window.sessionStorage?.setItem(TOKEN_STORAGE_KEY, fromFragment);
    window.history?.replaceState(null, '', window.location.pathname + window.location.search);
    return fromFragment;
  }
  return window.sessionStorage?.getItem(TOKEN_STORAGE_KEY) ?? null;
}

const API_TOKEN = readToken();

/** Every HTTP call to the backend goes through here, so each one is authorized. */
function apiFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = { ...init.headers, ...(API_TOKEN ? { [TOKEN_HEADER]: API_TOKEN } : {}) };
  return fetch(`${API_BASE}${path}`, { ...init, headers });
}

/** The server's own explanation (`detail`) when it sent one, else `<fallback>: <status>`.
 *  FastAPI's validation errors put a list in `detail`, which is not a message. */
async function detailError(res: Response, fallback: string): Promise<Error> {
  const err = await res.json().catch(() => ({ detail: res.statusText }));
  return new Error((typeof err.detail === 'string' && err.detail) || `${fallback}: ${res.status}`);
}

/** GET `path` and read JSON, or throw `<fallback>: <status>`. */
async function getJson<T>(path: string, fallback: string): Promise<T> {
  const res = await apiFetch(path);
  if (!res.ok) throw new Error(`${fallback}: ${res.status}`);
  return res.json();
}

/** GET `path` as binary sample arrays, or throw `<fallback>: <status>`. */
async function getArrays<Meta>(path: string, fallback: string): Promise<DecodedArrays<Meta>> {
  const res = await apiFetch(path, { headers: { Accept: ARRAYS_MEDIA_TYPE } });
  if (!res.ok) throw new Error(`${fallback}: ${res.status}`);
  return decodeArrays<Meta>(await res.arrayBuffer());
}

/** Send `body` as JSON and read the response, or throw the server's reason. */
async function sendJson<T>(method: 'POST' | 'PUT', path: string, body: unknown, fallback: string): Promise<T> {
  const res = await apiFetch(path, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw await detailError(res, fallback);
  return res.json();
}

// The session this window is showing. Sent with every data request so the
// backend answers for it, not for whichever session was loaded last (which
// may have been loaded by another window).
let dataSessionId: string | null = null;

/** Name the session the data routes should read; `null` means "the active one". */
export function setDataSession(sessionId: string | null): void {
  dataSessionId = sessionId;
}

function dataSessionParam(prefix: '?' | '&'): string {
  return dataSessionId ? `${prefix}session_id=${encodeURIComponent(dataSessionId)}` : '';
}

export interface SessionInfo {
  metadata: SessionMetadata;
  channels: {
    name: string;
    units: string;
    sampleCount: number;
    sampleRateHz: number;
    color: string;
    index: number;
  }[];
  durationMs: number;
  totalSamples: number;
  lapCount: number;
  recordedAt?: string | null;
}

export interface GPSData {
  timestamps: number[];
  lat: number[];
  lon: number[];
  speed: number[] | null;
  /** Units of the speed channel ('' when unknown / no speed channel). */
  speedUnits?: string;
}

export interface LocalSession {
  id: string;
  aim_session_id: string;
  filename: string;
  local_path: string | null;
  track_name: string;
  driver_name: string;
  vehicle_name: string;
  recorded_at: string | null;
  duration_s: number;
  lap_count: number;
  source: 'manual_upload' | 'aim_device';
  /** Set for AiM pulls: metadata is filled in by background indexing after download. */
  index_status?: AimIndexStatus;
  created_at: string;
  updated_at: string;
}

export interface AimStatus {
  connected: boolean;
  device: {
    ip: string;
    ssid: string;
    device_name: string;
    model?: string;
    serial?: string;
    vehicle?: string;
  } | null;
}

export interface AimSession {
  filename: string;
  size: number;
  date: string;
  hour: string;
  lap_count: number;
  vehicle: string;
  device_name: string;
  already_downloaded: boolean;
}

export interface Settings {
  aim_wifi_ssid: string;
  aim_device_ip: string;
  aim_device_port: number;
}

export function listSessions(): Promise<LocalSession[]> {
  return getJson('/api/sessions', 'Failed to list sessions');
}

export async function loadSession(sessionId: string): Promise<SessionInfo> {
  const res = await apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}/load`, { method: 'POST' });
  if (!res.ok) throw await detailError(res, 'Load failed');
  return res.json();
}

export function renameSession(sessionId: string, filename: string): Promise<LocalSession> {
  return sendJson('POST', `/api/sessions/${encodeURIComponent(sessionId)}/rename`, { filename }, 'Rename failed');
}

export async function deleteSession(sessionId: string): Promise<void> {
  const res = await apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}`, { method: 'DELETE' });
  if (!res.ok) throw new Error(`Delete failed: ${res.status}`);
}

export function getAimStatus(): Promise<AimStatus> {
  return getJson('/api/aim/status', 'Failed to get AiM status');
}

export function listAimSessions(): Promise<{ ok: boolean; sessions: AimSession[]; error?: string }> {
  return getJson('/api/aim/sessions', 'Failed to list AiM sessions');
}

export type AimIndexStatus = 'pending' | 'running' | 'ok' | 'failed';

export interface AimPullProgress {
  /** True only while the device is being read; indexing continues afterwards. */
  active: boolean;
  file_index: number;
  filename: string;
  bytes_received: number;
  bytes_total: number;
  indexing: Record<string, AimIndexStatus>;
}

export function fetchAimPullProgress(): Promise<AimPullProgress> {
  return getJson('/api/aim/pull/progress', 'Failed to fetch AiM pull progress');
}

export function pullFromAim(filenames: string[]): Promise<AimPullResponse> {
  return sendJson('POST', '/api/aim/pull', { filenames }, 'AiM pull failed');
}

export interface AimPullResult {
  filename: string;
  bytes: number;
  duration_s: number;
  session_id: string;
  index_status: AimIndexStatus;
  local_path: string;
}

export interface AimPullResponse {
  ok: boolean;
  downloaded: string[];
  errors?: string[];
  error?: string;
  results?: AimPullResult[];
}

export interface AimPullLogEntry {
  ts: string;
  action: 'list' | 'pull';
  status: 'ok' | 'download_failed' | 'parse_failed' | 'list_failed' | 'list_ok';
  device_ip: string;
  filename?: string;
  size: number;
  duration_s: number;
  session_id?: string;
  session_count?: number;
  error?: string;
}

export async function fetchAimPullLog(): Promise<AimPullLogEntry[]> {
  const { entries } = await getJson<{ entries: AimPullLogEntry[] }>('/api/aim/pull/log', 'Failed to fetch AiM pull log');
  return entries;
}

export function getSettings(): Promise<Settings> {
  return getJson('/api/settings', 'Failed to get settings');
}

export function updateSettings(settings: Partial<Settings>): Promise<Settings> {
  return sendJson('PUT', '/api/settings', settings, 'Failed to update settings');
}

export interface UploadProgress {
  loaded: number;
  total: number;
  /** Bytes per second over the last sample window. */
  ratePerSec: number;
  /** Estimated seconds remaining at the current rate. -1 if unknown. */
  etaSec: number;
}

/**
 * Upload an .xrk/.xrz file with progress reporting.
 *
 * Uses XMLHttpRequest because `fetch` has no upload-progress event in
 * browsers. The UI shows bytes, rate and ETA, so a slow or stalled upload
 * (from a phone at the track, say) is visible instead of looking like a
 * hung tab.
 */
export async function uploadFile(
  file: File,
  onProgress?: (p: UploadProgress) => void,
): Promise<SessionInfo & { sessionId: string }> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `${API_BASE}/api/upload`, true);
    // The one call that isn't `fetch`, so it needs the token set by hand.
    if (API_TOKEN) xhr.setRequestHeader(TOKEN_HEADER, API_TOKEN);

    let lastSampleTime = performance.now();
    let lastSampleBytes = 0;
    let smoothedRate = 0;

    xhr.upload.onprogress = (event) => {
      if (!onProgress) return;
      const now = performance.now();
      const dtSec = (now - lastSampleTime) / 1000;
      if (dtSec > 0.25) {
        const dB = event.loaded - lastSampleBytes;
        const instant = dB / dtSec;
        // EMA smoothing so the displayed rate doesn't jitter wildly.
        smoothedRate = smoothedRate === 0 ? instant : smoothedRate * 0.7 + instant * 0.3;
        lastSampleTime = now;
        lastSampleBytes = event.loaded;
      }
      const remaining = (event.total || 0) - event.loaded;
      const etaSec = smoothedRate > 0 && event.total ? remaining / smoothedRate : -1;
      onProgress({
        loaded: event.loaded,
        total: event.total || file.size,
        ratePerSec: smoothedRate,
        etaSec,
      });
    };

    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          resolve(JSON.parse(xhr.responseText));
        } catch (e) {
          reject(new Error('Server returned invalid JSON'));
        }
      } else {
        let detail = xhr.statusText;
        try {
          detail = JSON.parse(xhr.responseText).detail || detail;
        } catch {
          // ignore
        }
        reject(new Error(detail || `Upload failed: ${xhr.status}`));
      }
    };

    xhr.timeout = 120_000;
    xhr.onerror = () => reject(new Error('Network error during upload'));
    xhr.ontimeout = () => reject(new Error('Upload timed out'));
    xhr.onabort = () => reject(new Error('Upload aborted'));

    const formData = new FormData();
    formData.append('file', file);
    xhr.send(formData);
  });
}

export interface UploadLogEntry {
  ts: string;             // ISO8601
  filename: string;
  size: number;
  duration_s: number;
  client_ip: string;
  user_agent: string;
  status: 'ok' | 'parse_failed' | 'upload_failed';
  error?: string;
}

export async function fetchUploadLog(): Promise<UploadLogEntry[]> {
  const { entries } = await getJson<{ entries: UploadLogEntry[] }>('/api/uploads/log', 'Failed to fetch upload log');
  return entries;
}

export async function fetchChannelData(
  channels: string[],
): Promise<Map<string, ChannelData>> {
  if (channels.length === 0) return new Map();
  // Timestamps then values per channel, for the channels the session has.
  const { meta, arrays } = await getArrays<{ names: string[] }>(
    `/api/data?channels=${encodeURIComponent(channels.join(','))}${dataSessionParam('&')}`,
    'Failed to fetch channel data',
  );
  return new Map(meta.names.map((name, i) => [name, {
    timestamps: toNumbers(arrays[2 * i]),
    values: toNumbers(arrays[2 * i + 1]),
  }]));
}

/** Run a derived channel's Python script on the backend against `channels`. */
export function evaluatePython(expression: string, channels: Record<string, ChannelData>): Promise<ChannelData> {
  return sendJson('POST', '/api/derived/evaluate', { expression, channels }, 'Server error');
}

export async function fetchGPS(): Promise<GPSData | null> {
  // Arrays are timestamps, lat, lon, and speed when the session has a speed channel.
  const { meta, arrays } = await getArrays<{
    gps: { hasSpeed: boolean; speedUnits: string } | null;
  }>(`/api/gps${dataSessionParam('?')}`, 'Failed to fetch GPS');
  if (!meta.gps) return null;
  const [timestamps, lat, lon, speed] = arrays;
  return {
    timestamps: toNumbers(timestamps),
    lat: toNumbers(lat),
    lon: toNumbers(lon),
    // null (not zeros) when the session has no GPS speed channel.
    speed: meta.gps.hasSpeed ? toNumbers(speed) : null,
    speedUnits: meta.gps.speedUnits,
  };
}

export interface LapsResponse {
  laps: {
    lapNumber: number;
    startTime: number;
    endTime: number;
    source: LapSource;
  }[];
  source: LapSource;
}

export function fetchLaps(): Promise<LapsResponse> {
  return getJson(`/api/laps${dataSessionParam('?')}`, 'Failed to fetch laps');
}

export interface GPSPreview {
  points: [number, number][];
  bounds: {
    minLat: number;
    maxLat: number;
    minLon: number;
    maxLon: number;
  };
  pointCount: number;
}

export async function fetchGPSPreview(sessionId: string): Promise<GPSPreview | null> {
  const res = await apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}/gps-preview`);
  if (!res.ok) {
    if (res.status === 404) return null;
    throw new Error(`Failed to fetch GPS preview: ${res.status}`);
  }
  const data = await res.json();
  return data.preview;
}

export interface LiveDeviceInfo {
  ip: string;
  model: string;
  serial: string;
  vehicle: string;
}

export type LiveSnapshotMessage = {
  type: 'snapshot';
  /** Monotonic per-connection snapshot counter; a jump means data was skipped. */
  seq?: number;
  ts: number;
  subsystem: string;
  /** Opt-in only (connect with `?raw=1`) -- omitted by default to save ~1 KB/snapshot. */
  raw?: string;
  channels?: Record<string, number>;
  /** Channel name -> display unit; sent on the first snapshot and again only when the channel layout changes. */
  units?: Record<string, string>;
};

export type LiveWSMessage =
  | { type: 'connected'; device: LiveDeviceInfo }
  | LiveSnapshotMessage
  | { type: 'error'; message: string }
  // Device link cycling (routine ~30s AiM drop): 'reconnecting' until the
  // stream resumes as 'live' (with the gap length in ms).
  | { type: 'status'; state: 'reconnecting' | 'live'; gap_ms?: number; attempt?: number }
  | { type: 'heartbeat' }
  // Several snapshots sent in one WS frame when the sender falls behind the
  // device pump (e.g. a busy tab) -- apply each in order, same as if they'd
  // arrived one at a time.
  | { type: 'batch'; messages: LiveWSMessage[] };

export function liveWebSocketUrl(): string {
  const wsBase = API_BASE.replace(/^http/, 'ws');
  return `${wsBase}/api/live/ws`;
}

/** Subprotocols to open the live socket with: a browser cannot put a header on
 *  a WebSocket handshake, so the token rides along here. */
export function liveWebSocketProtocols(): string[] {
  return API_TOKEN ? [WS_SUBPROTOCOL, API_TOKEN] : [];
}
// Layout bodies are opaque here; the client validates them with
// components/live/layout-schema.ts `validateLayout`.

export interface LiveLayoutSelectionDTO {
  active: Partial<Record<'ev' | 'ic', string>>;
  pinned: string | null;
  last_used: string | null;
}

export interface LiveLayoutsResponse {
  layouts: unknown[];
  selection: LiveLayoutSelectionDTO;
}

export interface LiveChannelCache {
  vehicle_kind: 'ev' | 'ic';
  vehicle: string | null;
  serial: string | null;
  seen_at: string | null;
  channels: string[];
  /** Unit the logger declared for each channel. */
  units?: Record<string, string>;
}

export async function fetchLiveLayouts(): Promise<LiveLayoutsResponse> {
  const res = await apiFetch(`/api/live/layouts`);
  if (!res.ok) throw await detailError(res, 'Failed to load layouts');
  return res.json();
}

export function saveLiveLayout(layout: { id: string }): Promise<unknown> {
  return sendJson('PUT', `/api/live/layouts/${encodeURIComponent(layout.id)}`, layout, 'Failed to save layout');
}

export async function deleteLiveLayout(id: string): Promise<void> {
  const res = await apiFetch(`/api/live/layouts/${encodeURIComponent(id)}`, { method: 'DELETE' });
  if (!res.ok && res.status !== 404) throw await detailError(res, 'Failed to delete layout');
}

export function saveLiveLayoutSelection(selection: LiveLayoutSelectionDTO): Promise<LiveLayoutSelectionDTO> {
  return sendJson('PUT', '/api/live/layout-selection', selection, 'Failed to save layout selection');
}

export async function fetchLiveChannels(vehicle: 'ev' | 'ic'): Promise<LiveChannelCache> {
  const res = await apiFetch(`/api/live/channels?vehicle=${vehicle}`);
  if (!res.ok) throw await detailError(res, 'Failed to load cached channels');
  return res.json();
}

/** Per-channel display-unit conversion for the CSV: value * scale + offset. */
export type ExportConversions = Record<string, { unit: string; scale: number; offset: number }>;

export async function exportSessionCSV(
  sessionId: string,
  channels: string[],
  convert?: ExportConversions,
): Promise<Blob> {
  const params = new URLSearchParams({ channels: channels.join(',') });
  if (convert && Object.keys(convert).length > 0) params.set('convert', JSON.stringify(convert));
  const res = await apiFetch(
    `/api/sessions/${encodeURIComponent(sessionId)}/export?${params.toString()}`,
  );
  if (!res.ok) {
    throw new Error(`Export failed: ${res.status}`);
  }
  return res.blob();
}

export interface SessionFileDownload {
  blob: Blob;
  filename: string;
}

export async function fetchSessionFile(sessionId: string): Promise<SessionFileDownload> {
  const res = await apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}/file`);
  if (!res.ok) {
    throw new Error(`Download failed: ${res.status}`);
  }
  const filename =
    filenameFromContentDisposition(res.headers.get('Content-Disposition')) ?? 'session.xrk';
  return { blob: await res.blob(), filename };
}
