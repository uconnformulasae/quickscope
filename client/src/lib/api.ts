/**
 * QuickScope API Client
 * Communicates with the Python/libxrk backend
 */

import { filenameFromContentDisposition } from './contentDisposition';
import type { LapSource } from './xrk-parser';

export type { LapSource };

// In packaged Electron builds, preload.js injects window.__QUICKSCOPE_BACKEND__.
// In browser dev (`npm run dev`), fall back to the current hostname on port 8000.
declare global {
  interface Window {
    __QUICKSCOPE_BACKEND__?: string;
  }
}

const isHttps = typeof window !== 'undefined' && window.location.protocol === 'https:';
/** Backend origin. The one place this is worked out; import it, don't rebuild it. */
export const API_BASE =
  (typeof window !== 'undefined' && window.__QUICKSCOPE_BACKEND__) ||
  `${isHttps ? 'https' : 'http'}://${typeof window !== 'undefined' ? window.location.hostname : 'localhost'}:8000`;

/** The server's own explanation (`detail`) when it sent one, else `<fallback>: <status>`. */
async function detailError(res: Response, fallback: string): Promise<Error> {
  const err = await res.json().catch(() => ({ detail: res.statusText }));
  return new Error(err.detail || `${fallback}: ${res.status}`);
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

// ─── Types ──────────────────────────────────────────────────────────────────

export interface SessionInfo {
  metadata: {
    vehicle: string;
    driver: string;
    date: string;
    time: string;
    venue: string;
    championship: string;
    sessionType: string;
  };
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
  /** Set by the upload endpoint: id of the stored session. */
  sessionId?: string;
}

export interface ChannelDataResponse {
  [channelName: string]: {
    timestamps: number[];
    values: number[];
  };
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
  /** Absolute path of a video lined up with this log, when one is linked. */
  video_path?: string | null;
  /** Name of the linked video. A browser attach has a name but no path. */
  video_name?: string | null;
  /** videoTime = sessionTime + video_offset_s. Negative if the camera started first. */
  video_offset_s?: number;
  // Added for team sync; optional so older fixtures still type-check.
  /** Hash of the file; the session's identity on the team server. */
  sha256?: string | null;
  /** The server revision this row last matched; null if the server has never seen it. */
  remote_rev?: number | null;
  /** Synced fields edited here and not yet pushed. */
  dirty?: string[];
  upload_requested?: boolean;
  pending_delete?: boolean;
  /** Derived by the backend: local_only, queued, synced, edited, on_server, missing, deleting. */
  sync_state?: string;
  notes?: string;
  /** One of EVENT_TYPES or the team's own value; '' when not set. */
  event_type?: string;
  /** One of WEATHER or the team's own value; '' when not set. */
  weather?: string;
  /** NetID of whoever uploaded it to the team server; null until it is there. */
  uploaded_by?: string | null;
}

/** The fixed choices, the same as the backend (sanitize.py) and the team server. People may add their own. */
export const EVENT_TYPES = ['Endurance', 'Autocross', 'Acceleration', 'Skidpad', 'Testing', 'Other'] as const;
export const WEATHER = ['Dry', 'Damp', 'Wet'] as const;

/** What the upload form asks for. Event type, track and driver are required. */
export interface SessionDetails {
  event_type: string;
  track_name: string;
  driver_name: string;
  vehicle_name: string;
  weather: string;
  notes: string;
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
  /** Team sync server address; empty means sync is off. Edited in Team sync settings. */
  sync_server_url?: string;
}

// ─── Session Management ─────────────────────────────────────────────────────

export async function listSessions(): Promise<LocalSession[]> {
  const res = await fetch(`${API_BASE}/api/sessions`);
  if (!res.ok) throw new Error(`Failed to list sessions: ${res.status}`);
  return res.json();
}

export async function loadSession(sessionId: string): Promise<SessionInfo> {
  const res = await fetch(`${API_BASE}/api/sessions/${encodeURIComponent(sessionId)}/load`, { method: 'POST' });
  if (!res.ok) throw await detailError(res, 'Load failed');
  return res.json();
}

export async function renameSession(sessionId: string, filename: string): Promise<LocalSession> {
  const res = await fetch(`${API_BASE}/api/sessions/${encodeURIComponent(sessionId)}/rename`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ filename }),
  });
  if (!res.ok) throw await detailError(res, 'Rename failed');
  return res.json();
}

// ─── Team sync ──────────────────────────────────────────────────────────────

export type SyncState =
  | 'local_only' | 'queued' | 'synced' | 'edited' | 'on_server' | 'missing' | 'deleting';

export type SyncPhase = 'off' | 'signed_out' | 'idle' | 'syncing' | 'offline' | 'update_required';

export interface TeamUser {
  login: string;
  role: 'member' | 'admin';
}

export interface SyncStatus {
  /** A team server address is set. */
  configured: boolean;
  signed_in: boolean;
  user: TeamUser | null;
  state: SyncPhase;
  last_sync: string | null;
  /** Sessions the user asked to upload that have not gone yet. */
  queued_uploads: number;
  notices: string[];
}

export interface SignInStart {
  /** Identifies this sign-in; the app polls with it. */
  state: string;
  /** UConn's NetID login page, which sends the browser back to this laptop when done. */
  login_url: string;
  expires_in: number;
  interval: number;
}

export type SignInPoll =
  | { status: 'pending'; interval: number }
  | { status: 'signed_in'; user: TeamUser }
  | { status: 'error'; error: string };

async function postJson<T>(path: string, body: unknown, fallback: string): Promise<T> {
  const res = await fetch(`${API_BASE}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) throw await detailError(res, fallback);
  return res.json();
}

export async function getSyncStatus(): Promise<SyncStatus> {
  const res = await fetch(`${API_BASE}/api/sync/status`);
  if (!res.ok) throw new Error(`Failed to read sync status: ${res.status}`);
  return res.json();
}

export function startSignIn(): Promise<SignInStart> {
  return postJson('/api/sync/sign-in/start', undefined, 'Could not start sign-in');
}

export function pollSignIn(state: string): Promise<SignInPoll> {
  return postJson('/api/sync/sign-in/poll', { state }, 'Sign-in failed');
}

export async function signOutOfTeam(): Promise<void> {
  await postJson('/api/sync/sign-out', undefined, 'Sign-out failed');
}

export async function syncNow(): Promise<void> {
  await postJson('/api/sync/now', undefined, 'Could not start a sync');
}

export type TeamLogAction = 'uploaded' | 'edited' | 'deleted' | 'restored' | 'downloaded';

/** One thing somebody did to the team library. */
export interface TeamLogEntry {
  id: number;
  at: string;
  user: string;
  action: TeamLogAction;
  sha256: string;
  filename: string;
  /** For edits: field name to [old, new]. */
  changes: Record<string, [unknown, unknown]> | null;
}

/** The team log, newest first; `before` is the last id of the previous page. Admins only. */
export async function getTeamLog(before?: number): Promise<{ entries: TeamLogEntry[]; more: boolean }> {
  const res = await fetch(`${API_BASE}/api/sync/activity${before === undefined ? '' : `?before=${before}`}`);
  if (!res.ok) throw await detailError(res, 'Could not load the team log');
  return res.json();
}

/** A session deleted for the team. `restorable` is false once the server has cleared its file. */
export interface DeletedSession {
  sha256: string;
  filename: string;
  track_name: string;
  driver_name: string;
  deleted_at: string;
  restorable: boolean;
}

/** Admins only. */
export async function listDeletedSessions(): Promise<DeletedSession[]> {
  const res = await fetch(`${API_BASE}/api/sync/deleted`);
  if (!res.ok) throw await detailError(res, 'Could not list deleted sessions');
  return (await res.json()).sessions;
}

/** Admins only: bring a deleted session back for the whole team. */
export async function restoreDeletedSession(sha256: string): Promise<void> {
  await postJson(`/api/sync/deleted/${encodeURIComponent(sha256)}/restore`, undefined, 'Could not restore the session');
}

export async function clearSyncNotices(): Promise<void> {
  await postJson('/api/sync/notices/clear', undefined, 'Could not clear notices');
}

/** Ask for these sessions to be uploaded. Nothing leaves the laptop unless it is asked for here. */
export function uploadToTeam(
  ids: string[], details?: Partial<SessionDetails>,
): Promise<{ queued: string[]; skipped: string[] }> {
  return postJson('/api/sync/upload', details ? { ids, details } : { ids }, 'Could not queue the upload');
}

/** Download a team session's file to this computer without opening it. */
export function addToThisComputer(sessionId: string): Promise<LocalSession> {
  return postJson(`/api/sync/download/${encodeURIComponent(sessionId)}`, undefined, 'Could not download the session');
}

/** Delete for the whole team (admins only). Nobody's local file is touched. */
export function deleteForTeam(sessionId: string): Promise<LocalSession> {
  return postJson(`/api/sessions/${encodeURIComponent(sessionId)}/delete-for-team`, undefined, 'Could not delete for the team');
}

/** Edit driver, track, vehicle, notes or the recorded date. Send only what changed. */
export async function patchSessionMetadata(
  sessionId: string,
  changes: {
    track_name?: string;
    driver_name?: string;
    vehicle_name?: string;
    notes?: string;
    event_type?: string;
    weather?: string;
    /** Naive wall-clock ISO, or null to clear. */
    recorded_at?: string | null;
  },
): Promise<LocalSession> {
  const res = await fetch(`${API_BASE}/api/sessions/${encodeURIComponent(sessionId)}/metadata`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(changes),
  });
  if (!res.ok) throw await detailError(res, 'Save failed');
  return res.json();
}

/** Remove the session's file from this laptop. A session on the team server stays listed. */
export async function deleteSession(sessionId: string): Promise<void> {
  const res = await fetch(`${API_BASE}/api/sessions/${encodeURIComponent(sessionId)}`, { method: 'DELETE' });
  if (!res.ok) throw new Error(`Delete failed: ${res.status}`);
}

// ─── AiM Device ─────────────────────────────────────────────────────────────

export async function getAimStatus(): Promise<AimStatus> {
  const res = await fetch(`${API_BASE}/api/aim/status`);
  if (!res.ok) throw new Error(`Failed to get AiM status: ${res.status}`);
  return res.json();
}

export async function listAimSessions(): Promise<{ ok: boolean; sessions: AimSession[]; error?: string }> {
  const res = await fetch(`${API_BASE}/api/aim/sessions`);
  if (!res.ok) throw new Error(`Failed to list AiM sessions: ${res.status}`);
  return res.json();
}

export type AimIndexStatus = 'pending' | 'running' | 'ok' | 'failed';

export interface AimPullProgress {
  /** True only while the device is being read; indexing continues afterwards. */
  active: boolean;
  filenames: string[];
  file_index: number;
  file_count: number;
  filename: string;
  bytes_received: number;
  bytes_total: number;
  phase: 'idle' | 'download';
  indexing: Record<string, AimIndexStatus>;
}

export async function fetchAimPullProgress(): Promise<AimPullProgress> {
  const res = await fetch(`${API_BASE}/api/aim/pull/progress`);
  if (!res.ok) throw new Error(`Failed to fetch AiM pull progress: ${res.status}`);
  return res.json();
}

export async function pullFromAim(filenames: string[]): Promise<AimPullResponse> {
  const res = await fetch(`${API_BASE}/api/aim/pull`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ filenames }),
  });
  if (!res.ok) throw await detailError(res, 'AiM pull failed');
  return res.json();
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
  const res = await fetch(`${API_BASE}/api/aim/pull/log`);
  if (!res.ok) throw new Error(`Failed to fetch AiM pull log: ${res.status}`);
  const data = await res.json();
  return data.entries;
}

// ─── Settings ───────────────────────────────────────────────────────────────

export async function getSettings(): Promise<Settings> {
  const res = await fetch(`${API_BASE}/api/settings`);
  if (!res.ok) throw new Error(`Failed to get settings: ${res.status}`);
  return res.json();
}

export async function updateSettings(settings: Partial<Settings>): Promise<Settings> {
  const res = await fetch(`${API_BASE}/api/settings`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(settings),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(typeof err.detail === 'string' ? err.detail : `Failed to update settings: ${res.status}`);
  }
  return res.json();
}

// ─── Analysis (existing — operate on loaded session) ────────────────────────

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
 * Uses XMLHttpRequest because the standard `fetch` API has no upload-progress
 * event in browsers. This is critical for diagnosing the "phone uploads were
 * slow and never showed up" report — we now show byte progress + rate +
 * ETA in the UI, and a stalled connection becomes obvious instead of
 * looking like a hung tab.
 */
export async function uploadFile(
  file: File,
  onProgress?: (p: UploadProgress) => void,
): Promise<SessionInfo> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `${API_BASE}/api/upload`, true);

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
  const res = await fetch(`${API_BASE}/api/uploads/log`);
  if (!res.ok) throw new Error(`Failed to fetch upload log: ${res.status}`);
  const data = await res.json();
  return data.entries;
}

export async function fetchChannelData(
  channels: string[],
): Promise<Map<string, { timestamps: number[]; values: number[] }>> {
  if (channels.length === 0) return new Map();

  const res = await fetch(
    `${API_BASE}/api/data?channels=${encodeURIComponent(channels.join(','))}${dataSessionParam('&')}`,
  );

  if (!res.ok) {
    throw new Error(`Failed to fetch channel data: ${res.status}`);
  }

  const data: ChannelDataResponse = await res.json();
  const map = new Map<string, { timestamps: number[]; values: number[] }>();
  for (const [name, channelData] of Object.entries(data)) {
    map.set(name, channelData);
  }
  return map;
}

export async function fetchGPS(): Promise<GPSData | null> {
  const res = await fetch(`${API_BASE}/api/gps${dataSessionParam('?')}`);
  if (!res.ok) {
    throw new Error(`Failed to fetch GPS: ${res.status}`);
  }
  const data = await res.json();
  return data.gps || null;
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

export async function fetchLaps(): Promise<LapsResponse> {
  const res = await fetch(`${API_BASE}/api/laps${dataSessionParam('?')}`);
  if (!res.ok) {
    throw new Error(`Failed to fetch laps: ${res.status}`);
  }
  return res.json();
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
  const res = await fetch(`${API_BASE}/api/sessions/${encodeURIComponent(sessionId)}/gps-preview`);
  if (!res.ok) {
    if (res.status === 404) return null;
    throw new Error(`Failed to fetch GPS preview: ${res.status}`);
  }
  const data = await res.json();
  return data.preview;
}

// ─── Live streaming ─────────────────────────────────────────────────────────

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
  // Replace http(s) with ws(s) for the live endpoint.
  const wsBase = API_BASE.replace(/^http/, 'ws');
  return `${wsBase}/api/live/ws`;
}

// ─── Live dashboard layouts ─────────────────────────────────────────────────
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
  const res = await fetch(`${API_BASE}/api/live/layouts`);
  if (!res.ok) throw await detailError(res, 'Failed to load layouts');
  return res.json();
}

export async function saveLiveLayout(layout: { id: string }): Promise<unknown> {
  const res = await fetch(`${API_BASE}/api/live/layouts/${encodeURIComponent(layout.id)}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(layout),
  });
  if (!res.ok) throw await detailError(res, 'Failed to save layout');
  return res.json();
}

export async function deleteLiveLayout(id: string): Promise<void> {
  const res = await fetch(`${API_BASE}/api/live/layouts/${encodeURIComponent(id)}`, { method: 'DELETE' });
  if (!res.ok && res.status !== 404) throw await detailError(res, 'Failed to delete layout');
}

export async function saveLiveLayoutSelection(selection: LiveLayoutSelectionDTO): Promise<LiveLayoutSelectionDTO> {
  const res = await fetch(`${API_BASE}/api/live/layout-selection`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(selection),
  });
  if (!res.ok) throw await detailError(res, 'Failed to save layout selection');
  return res.json();
}

export async function fetchLiveChannels(vehicle: 'ev' | 'ic'): Promise<LiveChannelCache> {
  const res = await fetch(`${API_BASE}/api/live/channels?vehicle=${vehicle}`);
  if (!res.ok) throw await detailError(res, 'Failed to load cached channels');
  return res.json();
}

/** Per-channel display-unit conversion for the CSV: value * scale + offset. */
export type ExportConversions = Record<string, { unit: string; scale: number; offset: number }>;

export async function exportCSV(channels: string[], convert?: ExportConversions): Promise<Blob> {
  const params = new URLSearchParams({ channels: channels.join(',') });
  if (convert && Object.keys(convert).length > 0) params.set('convert', JSON.stringify(convert));
  const res = await fetch(`${API_BASE}/api/export?${params.toString()}`);
  if (!res.ok) {
    throw new Error(`Export failed: ${res.status}`);
  }
  return res.blob();
}

export async function exportSessionCSV(
  sessionId: string,
  channels: string[],
  convert?: ExportConversions,
): Promise<Blob> {
  const params = new URLSearchParams({ channels: channels.join(',') });
  if (convert && Object.keys(convert).length > 0) params.set('convert', JSON.stringify(convert));
  const res = await fetch(
    `${API_BASE}/api/sessions/${encodeURIComponent(sessionId)}/export?${params.toString()}`,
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

/** URL the video element loads. The response accepts range requests so seeking works. */
export function sessionVideoUrl(sessionId: string): string {
  return `${API_BASE}/api/sessions/${encodeURIComponent(sessionId)}/video`;
}

export async function updateSessionVideo(
  sessionId: string,
  body: { path?: string | null; name?: string | null; offset_s?: number },
): Promise<LocalSession> {
  const res = await fetch(`${API_BASE}/api/sessions/${encodeURIComponent(sessionId)}/video`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw await detailError(res, 'Failed to update video');
  return res.json();
}
export async function fetchSessionFile(sessionId: string): Promise<SessionFileDownload> {
  const res = await fetch(`${API_BASE}/api/sessions/${encodeURIComponent(sessionId)}/file`);
  if (!res.ok) {
    throw new Error(`Download failed: ${res.status}`);
  }
  const filename =
    filenameFromContentDisposition(res.headers.get('Content-Disposition')) ?? 'session.xrk';
  return { blob: await res.blob(), filename };
}
