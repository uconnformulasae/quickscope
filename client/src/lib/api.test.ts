import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  deleteSession,
  exportCSV,
  exportSessionCSV,
  fetchSessionFile,
  fetchAimPullLog,
  fetchChannelData,
  fetchGPS,
  fetchGPSPreview,
  fetchLaps,
  fetchUploadLog,
  getSettings,
  listSessions,
  liveWebSocketUrl,
  loadSession,
  patchSessionMetadata,
  clearSyncNotices,
  deleteForTeam,
  getSyncStatus,
  pollSignIn,
  signOutOfTeam,
  startSignIn,
  syncNow,
  uploadToTeam,
  pullFromAim,
  renameSession,
  setDataSession,
  updateSessionVideo,
  updateSettings,
} from './api';

// No window in the node test environment → API_BASE falls back to localhost.
const BASE = 'http://localhost:8000';

function jsonResponse(body: unknown, init: { status?: number; statusText?: string } = {}) {
  const status = init.status ?? 200;
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: init.statusText ?? '',
    json: async () => body,
    blob: async () => new Blob([JSON.stringify(body)]),
  } as Response;
}

function badJsonResponse(status: number, statusText: string) {
  return {
    ok: false,
    status,
    statusText,
    json: async () => { throw new SyntaxError('bad json'); },
  } as unknown as Response;
}

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('session endpoints', () => {
  it('lists sessions', async () => {
    fetchMock.mockResolvedValue(jsonResponse([{ id: 'a' }]));
    await expect(listSessions()).resolves.toEqual([{ id: 'a' }]);
    expect(fetchMock).toHaveBeenCalledWith(`${BASE}/api/sessions`);
  });

  it('throws with the status code when listing fails', async () => {
    fetchMock.mockResolvedValue(jsonResponse({}, { status: 500 }));
    await expect(listSessions()).rejects.toThrow('Failed to list sessions: 500');
  });

  it('loads a session with POST', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ durationMs: 1 }));
    await expect(loadSession('abc')).resolves.toEqual({ durationMs: 1 });
    expect(fetchMock).toHaveBeenCalledWith(`${BASE}/api/sessions/abc/load`, { method: 'POST' });
  });

  it('surfaces the backend detail when loading fails', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ detail: 'Session file missing' }, { status: 404 }));
    await expect(loadSession('abc')).rejects.toThrow('Session file missing');
  });

  it('falls back to statusText when the error body is not JSON', async () => {
    fetchMock.mockResolvedValue(badJsonResponse(502, 'Bad Gateway'));
    await expect(loadSession('abc')).rejects.toThrow('Bad Gateway');
  });

  it('renames with a JSON body', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ id: 'abc', filename: 'new.xrk' }));
    await renameSession('abc', 'new.xrk');
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`${BASE}/api/sessions/abc/rename`);
    expect(init.method).toBe('POST');
    expect(init.headers).toEqual({ 'Content-Type': 'application/json' });
    expect(JSON.parse(init.body)).toEqual({ filename: 'new.xrk' });
  });

  it('surfaces rename errors', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ detail: 'Invalid filename' }, { status: 400 }));
    await expect(renameSession('abc', '../x')).rejects.toThrow('Invalid filename');
  });

  it('deletes with DELETE and throws on failure', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(null));
    await deleteSession('abc');
    expect(fetchMock).toHaveBeenCalledWith(`${BASE}/api/sessions/abc`, { method: 'DELETE' });

    fetchMock.mockResolvedValueOnce(jsonResponse(null, { status: 404 }));
    await expect(deleteSession('abc')).rejects.toThrow('Delete failed: 404');
  });
});

describe('AiM endpoints', () => {
  it('posts filenames to pull', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ ok: true, downloaded: ['a.xrz'] }));
    await expect(pullFromAim(['a.xrz'])).resolves.toEqual({ ok: true, downloaded: ['a.xrz'] });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`${BASE}/api/aim/pull`);
    expect(JSON.parse(init.body)).toEqual({ filenames: ['a.xrz'] });
  });

  it('surfaces pull errors', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ detail: 'busy' }, { status: 409 }));
    await expect(pullFromAim(['a.xrz'])).rejects.toThrow('busy');
  });

  it('unwraps pull and upload log entries', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ entries: [{ ts: 't' }] }));
    await expect(fetchAimPullLog()).resolves.toEqual([{ ts: 't' }]);
    await expect(fetchUploadLog()).resolves.toEqual([{ ts: 't' }]);
  });
});

describe('settings endpoints', () => {
  it('gets and updates settings', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ aim_device_ip: '10.0.0.1' }));
    await expect(getSettings()).resolves.toEqual({ aim_device_ip: '10.0.0.1' });

    await updateSettings({ aim_device_ip: '10.0.0.2' });
    const [url, init] = fetchMock.mock.calls[1];
    expect(url).toBe(`${BASE}/api/settings`);
    expect(init.method).toBe('PUT');
    expect(JSON.parse(init.body)).toEqual({ aim_device_ip: '10.0.0.2' });
  });

  it('throws when updating settings fails', async () => {
    fetchMock.mockResolvedValue(jsonResponse({}, { status: 500 }));
    await expect(updateSettings({})).rejects.toThrow('Failed to update settings: 500');
  });
});

describe('analysis endpoints', () => {
  it('returns an empty map without a request when no channels are asked for', async () => {
    const result = await fetchChannelData([]);
    expect(result.size).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('url-encodes channel names and returns a map', async () => {
    fetchMock.mockResolvedValue(jsonResponse({
      'GPS Speed': { timestamps: [0], values: [1] },
      RPM: { timestamps: [0], values: [2] },
    }));
    const result = await fetchChannelData(['GPS Speed', 'RPM']);
    expect(fetchMock).toHaveBeenCalledWith(`${BASE}/api/data?channels=GPS%20Speed%2CRPM`);
    expect([...result.keys()]).toEqual(['GPS Speed', 'RPM']);
    expect(result.get('RPM')).toEqual({ timestamps: [0], values: [2] });
  });

  it('throws when channel data fails', async () => {
    fetchMock.mockResolvedValue(jsonResponse({}, { status: 400 }));
    await expect(fetchChannelData(['x'])).rejects.toThrow('Failed to fetch channel data: 400');
  });

  it('returns GPS data or null', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ gps: { lat: [1] } }));
    await expect(fetchGPS()).resolves.toEqual({ lat: [1] });
    fetchMock.mockResolvedValueOnce(jsonResponse({ gps: null }));
    await expect(fetchGPS()).resolves.toBeNull();
  });

  it('returns null for a missing GPS preview but throws on other errors', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ preview: { pointCount: 3 } }));
    await expect(fetchGPSPreview('s1')).resolves.toEqual({ pointCount: 3 });
    expect(fetchMock).toHaveBeenLastCalledWith(`${BASE}/api/sessions/s1/gps-preview`);

    fetchMock.mockResolvedValueOnce(jsonResponse({}, { status: 404 }));
    await expect(fetchGPSPreview('s1')).resolves.toBeNull();

    fetchMock.mockResolvedValueOnce(jsonResponse({}, { status: 500 }));
    await expect(fetchGPSPreview('s1')).rejects.toThrow('Failed to fetch GPS preview: 500');
  });

  it('exports CSV as a blob', async () => {
    fetchMock.mockResolvedValue(jsonResponse('a,b'));
    const blob = await exportCSV(['RPM', 'Speed']);
    expect(blob).toBeInstanceOf(Blob);
    expect(fetchMock).toHaveBeenCalledWith(`${BASE}/api/export?channels=RPM%2CSpeed`);
  });

  it('throws when export fails', async () => {
    fetchMock.mockResolvedValue(jsonResponse({}, { status: 400 }));
    await expect(exportCSV(['RPM'])).rejects.toThrow('Export failed: 400');
  });

  it('exports a stored session CSV as a blob', async () => {
    fetchMock.mockResolvedValue(jsonResponse('a,b'));
    const blob = await exportSessionCSV('sid-1', ['RPM']);
    expect(blob).toBeInstanceOf(Blob);
    expect(fetchMock).toHaveBeenCalledWith(`${BASE}/api/sessions/sid-1/export?channels=RPM`);
  });

  it('downloads the session file as a blob with filename from Content-Disposition', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      headers: { get: (name: string) => (name.toLowerCase() === 'content-disposition' ? 'attachment; filename="run.xrk"' : null) },
      blob: async () => new Blob(['xrk']),
    } as Response);
    const { blob, filename } = await fetchSessionFile('sid-2');
    expect(blob).toBeInstanceOf(Blob);
    expect(filename).toBe('run.xrk');
    expect(fetchMock).toHaveBeenCalledWith(`${BASE}/api/sessions/sid-2/file`);
  });

  it('saves only the video name for a browser attach, never the file', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ video_name: 'lap.mp4' }));
    await updateSessionVideo('sid', { name: 'lap.mp4', offset_s: 0 });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`${BASE}/api/sessions/sid/video`);
    expect(init.method).toBe('PUT');
    expect(JSON.parse(init.body)).toEqual({ name: 'lap.mp4', offset_s: 0 });
  });
});

describe('liveWebSocketUrl', () => {
  it('swaps http for ws', () => {
    expect(liveWebSocketUrl()).toBe('ws://localhost:8000/api/live/ws');
  });
});

describe('data session', () => {
  afterEach(() => setDataSession(null));

  it('names the shown session on every data request', async () => {
    fetchMock.mockImplementation(async () => jsonResponse({ gps: null, laps: [], source: 'none' }));
    setDataSession('sid 1');

    await fetchChannelData(['RPM']);
    await fetchGPS();
    await fetchLaps();

    expect(fetchMock.mock.calls.map(c => c[0])).toEqual([
      `${BASE}/api/data?channels=RPM&session_id=sid%201`,
      `${BASE}/api/gps?session_id=sid%201`,
      `${BASE}/api/laps?session_id=sid%201`,
    ]);
  });

  it('sends no session id once the session is closed', async () => {
    fetchMock.mockImplementation(async () => jsonResponse({ gps: null, laps: [], source: 'none' }));
    setDataSession('sid-1');
    setDataSession(null);

    await fetchGPS();
    await fetchLaps();

    expect(fetchMock.mock.calls.map(c => c[0])).toEqual([`${BASE}/api/gps`, `${BASE}/api/laps`]);
  });
});


describe('session metadata', () => {
  it('patches only the given fields', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ id: 's1', notes: 'wet' }));
    await expect(patchSessionMetadata('s1', { notes: 'wet', recorded_at: null })).resolves.toEqual({ id: 's1', notes: 'wet' });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`${BASE}/api/sessions/s1/metadata`);
    expect(init.method).toBe('PATCH');
    expect(JSON.parse(init.body)).toEqual({ notes: 'wet', recorded_at: null });
  });

  it('surfaces the server message', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ detail: 'Notes is too long (max 10000 characters)' }, { status: 422 }));
    await expect(patchSessionMetadata('s1', { notes: 'x' })).rejects.toThrow('too long');
  });
});


describe('team sync', () => {
  it('reads the sync status', async () => {
    const status = { configured: true, signed_in: true, user: { login: 'pat', role: 'admin' }, state: 'idle',
      last_sync: null, queued_uploads: 2, notices: [] };
    fetchMock.mockResolvedValue(jsonResponse(status));
    await expect(getSyncStatus()).resolves.toEqual(status);
    expect(fetchMock.mock.calls[0][0]).toBe(`${BASE}/api/sync/status`);
  });

  it('starts sign-in and returns the UConn login address', async () => {
    const code = { state: 'abc', login_url: 'https://login.uconn.edu/cas/login?service=x', expires_in: 600, interval: 2 };
    fetchMock.mockResolvedValue(jsonResponse(code));
    await expect(startSignIn()).resolves.toEqual(code);
    expect(fetchMock.mock.calls[0][1].method).toBe('POST');
    expect(fetchMock.mock.calls[0][0]).toBe(`${BASE}/api/sync/sign-in/start`);
  });

  it('surfaces why sign-in could not start', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ detail: 'Set the team server address first.' }, { status: 400 }));
    await expect(startSignIn()).rejects.toThrow('Set the team server address first.');
  });

  it('polls with the sign-in state', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ status: 'pending', interval: 2 }));
    await expect(pollSignIn('abc')).resolves.toEqual({ status: 'pending', interval: 2 });
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ state: 'abc' });
    expect(fetchMock.mock.calls[0][0]).toBe(`${BASE}/api/sync/sign-in/poll`);
  });

  it('signs out, syncs now and clears notices with POSTs', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ ok: true }));
    await signOutOfTeam();
    await syncNow();
    await clearSyncNotices();
    expect(fetchMock.mock.calls.map((c) => [c[0], c[1].method])).toEqual([
      [`${BASE}/api/sync/sign-out`, 'POST'],
      [`${BASE}/api/sync/now`, 'POST'],
      [`${BASE}/api/sync/notices/clear`, 'POST'],
    ]);
  });

  it('asks the backend to upload the chosen sessions', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ queued: ['a'], skipped: ['b'] }));
    await expect(uploadToTeam(['a', 'b'])).resolves.toEqual({ queued: ['a'], skipped: ['b'] });
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ ids: ['a', 'b'] });
    expect(fetchMock.mock.calls[0][0]).toBe(`${BASE}/api/sync/upload`);
  });

  it('surfaces why an upload request was refused', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ detail: 'Sign in to the team server first.' }, { status: 400 }));
    await expect(uploadToTeam(['a'])).rejects.toThrow('Sign in to the team server first.');
  });

  it('deletes for the team through its own route, not the local delete', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ id: 's 1', sync_state: 'deleting' }));
    await expect(deleteForTeam('s 1')).resolves.toMatchObject({ sync_state: 'deleting' });
    expect(fetchMock.mock.calls[0][0]).toBe(`${BASE}/api/sessions/s%201/delete-for-team`);
    expect(fetchMock.mock.calls[0][1].method).toBe('POST');
  });

  it('shows the server message when a team delete is refused', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ detail: 'Only team admins can delete a session for the whole team.' }, { status: 403 }));
    await expect(deleteForTeam('s1')).rejects.toThrow('Only team admins');
  });
});
