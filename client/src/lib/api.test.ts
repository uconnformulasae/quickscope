import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  deleteSession,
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
  pullFromAim,
  renameSession,
  setDataSession,
  updateSettings,
} from './api';
import { ARRAYS_MEDIA_TYPE } from './binaryArrays';
import { binaryArrays, json } from '../test/fetch';

// No window in the node test environment → API_BASE falls back to localhost.
const BASE = 'http://localhost:8000';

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

describe('session endpoints', () => {
  it('lists sessions', async () => {
    fetchMock.mockResolvedValue(json([{ id: 'a' }]));
    await expect(listSessions()).resolves.toEqual([{ id: 'a' }]);
    expect(fetchMock).toHaveBeenCalledWith(`${BASE}/api/sessions`, expect.anything());
  });

  it('throws with the status code when listing fails', async () => {
    fetchMock.mockResolvedValue(json({}, 500));
    await expect(listSessions()).rejects.toThrow('Failed to list sessions: 500');
  });

  it('loads a session with POST', async () => {
    fetchMock.mockResolvedValue(json({ durationMs: 1 }));
    await expect(loadSession('abc')).resolves.toEqual({ durationMs: 1 });
    expect(fetchMock).toHaveBeenCalledWith(`${BASE}/api/sessions/abc/load`, expect.objectContaining({ method: 'POST' }));
  });

  it('surfaces the backend detail when loading fails', async () => {
    fetchMock.mockResolvedValue(json({ detail: 'Session file missing' }, 404));
    await expect(loadSession('abc')).rejects.toThrow('Session file missing');
  });

  it('falls back to statusText when the error body is not JSON', async () => {
    fetchMock.mockResolvedValue(badJsonResponse(502, 'Bad Gateway'));
    await expect(loadSession('abc')).rejects.toThrow('Bad Gateway');
  });

  it('ignores a detail that is not a message (FastAPI sends a list on 422)', async () => {
    fetchMock.mockResolvedValue(json({ detail: [{ loc: ['query'], msg: 'field required' }] }, 422));
    await expect(loadSession('abc')).rejects.toThrow(/^Load failed: 422$/);
  });

  it('renames with a JSON body', async () => {
    fetchMock.mockResolvedValue(json({ id: 'abc', filename: 'new.xrk' }));
    await renameSession('abc', 'new.xrk');
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`${BASE}/api/sessions/abc/rename`);
    expect(init.method).toBe('POST');
    expect(init.headers).toEqual({ 'Content-Type': 'application/json' });
    expect(JSON.parse(init.body)).toEqual({ filename: 'new.xrk' });
  });

  it('surfaces rename errors', async () => {
    fetchMock.mockResolvedValue(json({ detail: 'Invalid filename' }, 400));
    await expect(renameSession('abc', '../x')).rejects.toThrow('Invalid filename');
  });

  it('deletes with DELETE and throws on failure', async () => {
    fetchMock.mockResolvedValueOnce(json(null));
    await deleteSession('abc');
    expect(fetchMock).toHaveBeenCalledWith(`${BASE}/api/sessions/abc`, expect.objectContaining({ method: 'DELETE' }));

    fetchMock.mockResolvedValueOnce(json(null, 404));
    await expect(deleteSession('abc')).rejects.toThrow('Delete failed: 404');
  });
});

describe('AiM endpoints', () => {
  it('posts filenames to pull', async () => {
    fetchMock.mockResolvedValue(json({ ok: true, downloaded: ['a.xrz'] }));
    await expect(pullFromAim(['a.xrz'])).resolves.toEqual({ ok: true, downloaded: ['a.xrz'] });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`${BASE}/api/aim/pull`);
    expect(JSON.parse(init.body)).toEqual({ filenames: ['a.xrz'] });
  });

  it('surfaces pull errors', async () => {
    fetchMock.mockResolvedValue(json({ detail: 'busy' }, 409));
    await expect(pullFromAim(['a.xrz'])).rejects.toThrow('busy');
  });

  it('unwraps pull and upload log entries', async () => {
    fetchMock.mockResolvedValue(json({ entries: [{ ts: 't' }] }));
    await expect(fetchAimPullLog()).resolves.toEqual([{ ts: 't' }]);
    await expect(fetchUploadLog()).resolves.toEqual([{ ts: 't' }]);
  });
});

describe('settings endpoints', () => {
  it('gets and updates settings', async () => {
    fetchMock.mockResolvedValue(json({ aim_device_ip: '10.0.0.1' }));
    await expect(getSettings()).resolves.toEqual({ aim_device_ip: '10.0.0.1' });

    await updateSettings({ aim_device_ip: '10.0.0.2' });
    const [url, init] = fetchMock.mock.calls[1];
    expect(url).toBe(`${BASE}/api/settings`);
    expect(init.method).toBe('PUT');
    expect(JSON.parse(init.body)).toEqual({ aim_device_ip: '10.0.0.2' });
  });

  it('throws when updating settings fails', async () => {
    fetchMock.mockResolvedValue(json({}, 500));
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
    fetchMock.mockResolvedValue(binaryArrays(
      { names: ['GPS Speed', 'RPM'] }, [[0], [1], [0], [2]],
    ));
    const result = await fetchChannelData(['GPS Speed', 'RPM']);
    expect(fetchMock).toHaveBeenCalledWith(
      `${BASE}/api/data?channels=GPS%20Speed%2CRPM`,
      expect.objectContaining({ headers: expect.objectContaining({ Accept: ARRAYS_MEDIA_TYPE }) }),
    );
    expect([...result.keys()]).toEqual(['GPS Speed', 'RPM']);
    expect(result.get('RPM')).toEqual({ timestamps: [0], values: [2] });
  });

  it('returns only the channels the session has', async () => {
    fetchMock.mockResolvedValue(binaryArrays({ names: ['RPM'] }, [[0], [2]]));
    const result = await fetchChannelData(['RPM', 'nope']);
    expect([...result.keys()]).toEqual(['RPM']);
  });

  it('throws when channel data fails', async () => {
    fetchMock.mockResolvedValue(json({}, 400));
    await expect(fetchChannelData(['x'])).rejects.toThrow('Failed to fetch channel data: 400');
  });

  it('returns GPS data, with speed only when the session has a speed channel', async () => {
    fetchMock.mockResolvedValueOnce(binaryArrays(
      { gps: { hasSpeed: true, speedUnits: 'mph' } },
      [[0, 10], [1.5, 1.6], [-2.5, -2.6], [30, 31]],
    ));
    await expect(fetchGPS()).resolves.toEqual({
      timestamps: [0, 10], lat: [1.5, 1.6], lon: [-2.5, -2.6], speed: [30, 31], speedUnits: 'mph',
    });

    fetchMock.mockResolvedValueOnce(binaryArrays(
      { gps: { hasSpeed: false, speedUnits: '' } }, [[0], [1.5], [-2.5]],
    ));
    await expect(fetchGPS()).resolves.toMatchObject({ speed: null, speedUnits: '' });

    fetchMock.mockResolvedValueOnce(binaryArrays({ gps: null }, []));
    await expect(fetchGPS()).resolves.toBeNull();
  });

  it('returns null for a missing GPS preview but throws on other errors', async () => {
    fetchMock.mockResolvedValueOnce(json({ preview: { pointCount: 3 } }));
    await expect(fetchGPSPreview('s1')).resolves.toEqual({ pointCount: 3 });
    expect(fetchMock).toHaveBeenLastCalledWith(`${BASE}/api/sessions/s1/gps-preview`, expect.anything());

    fetchMock.mockResolvedValueOnce(json({}, 404));
    await expect(fetchGPSPreview('s1')).resolves.toBeNull();

    fetchMock.mockResolvedValueOnce(json({}, 500));
    await expect(fetchGPSPreview('s1')).rejects.toThrow('Failed to fetch GPS preview: 500');
  });

  it('throws when export fails', async () => {
    fetchMock.mockResolvedValue(json({}, 400));
    await expect(exportSessionCSV('sid-1', ['RPM'])).rejects.toThrow('Export failed: 400');
  });

  it('exports a stored session CSV as a blob', async () => {
    fetchMock.mockResolvedValue(json('a,b'));
    const blob = await exportSessionCSV('sid-1', ['RPM']);
    expect(blob).toBeInstanceOf(Blob);
    expect(fetchMock).toHaveBeenCalledWith(`${BASE}/api/sessions/sid-1/export?channels=RPM`, expect.anything());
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
    expect(fetchMock).toHaveBeenCalledWith(`${BASE}/api/sessions/sid-2/file`, expect.anything());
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
    fetchMock.mockImplementation(async (url: string) =>
      (url.includes('/api/data')
        ? binaryArrays({ names: [] }, [])
        : url.includes('/api/gps')
          ? binaryArrays({ gps: null }, [])
          : json({ laps: [], source: 'none' })));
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
    fetchMock.mockImplementation(async (url: string) =>
      (url.includes('/api/data')
        ? binaryArrays({ names: [] }, [])
        : url.includes('/api/gps')
          ? binaryArrays({ gps: null }, [])
          : json({ laps: [], source: 'none' })));
    setDataSession('sid-1');
    setDataSession(null);

    await fetchGPS();
    await fetchLaps();

    expect(fetchMock.mock.calls.map(c => c[0])).toEqual([`${BASE}/api/gps`, `${BASE}/api/laps`]);
  });
});

describe('API token', () => {
  const HEADER = 'X-QuickScope-Token';

  /** api.ts reads the token once, at import, so each case needs a fresh module. */
  async function importApiIn(windowOverrides: Record<string, unknown>) {
    const store = new Map<string, string>(
      (windowOverrides.storedToken as [string, string][]) ?? [],
    );
    const replaced: string[] = [];
    vi.resetModules();
    vi.stubGlobal('window', {
      location: { protocol: 'http:', hostname: 'localhost', pathname: '/app', search: '', hash: '' },
      sessionStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => void store.set(k, v),
      },
      history: { replaceState: (_s: unknown, _t: string, url: string) => void replaced.push(url) },
      ...windowOverrides,
    });
    return { api: await import('./api'), store, replaced };
  }

  it('sends the token the desktop shell handed it on every call', async () => {
    const { api } = await importApiIn({ __QUICKSCOPE_TOKEN__: 'tok-1' });
    fetchMock.mockResolvedValue(json([]));

    await api.listSessions();
    await api.deleteSession('abc');
    // The binary sample requests carry it next to their Accept header.
    fetchMock.mockResolvedValue(binaryArrays({ names: [] }, []));
    await api.fetchChannelData(['RPM']);
    fetchMock.mockResolvedValue(binaryArrays({ gps: null }, []));
    await api.fetchGPS();

    for (const [, init] of fetchMock.mock.calls) {
      expect((init as RequestInit).headers).toMatchObject({ [HEADER]: 'tok-1' });
    }
  });

  it('sends no token when the backend was started without one', async () => {
    const { api } = await importApiIn({});
    fetchMock.mockResolvedValue(json([]));

    await api.listSessions();

    expect((fetchMock.mock.calls[0][1] as RequestInit).headers).toEqual({});
  });

  it('offers the token to the live socket as a subprotocol', async () => {
    const { api } = await importApiIn({ __QUICKSCOPE_TOKEN__: 'tok-2' });
    expect(api.liveWebSocketProtocols()).toEqual(['quickscope', 'tok-2']);

    const { api: tokenless } = await importApiIn({});
    expect(tokenless.liveWebSocketProtocols()).toEqual([]);
  });

  it('takes a token from the URL fragment and keeps it out of the address bar', async () => {
    const { api, store, replaced } = await importApiIn({
      location: { protocol: 'http:', hostname: '192.168.1.50', pathname: '/app', search: '', hash: '#token=lan-tok' },
    });
    fetchMock.mockResolvedValue(json([]));

    await api.listSessions();

    expect((fetchMock.mock.calls[0][1] as RequestInit).headers).toMatchObject({ [HEADER]: 'lan-tok' });
    expect(store.get('quickscope.apiToken')).toBe('lan-tok');
    expect(replaced).toEqual(['/app']);
  });

  it('reuses the token this tab already stored', async () => {
    const { api } = await importApiIn({ storedToken: [['quickscope.apiToken', 'kept']] });
    fetchMock.mockResolvedValue(json([]));

    await api.listSessions();

    expect((fetchMock.mock.calls[0][1] as RequestInit).headers).toMatchObject({ [HEADER]: 'kept' });
  });
});

describe('API token on the upload', () => {
  /** Uploads use XMLHttpRequest for its progress events, so the token is set
   *  by hand there rather than by the shared fetch helper. */
  class FakeXHR {
    static last: FakeXHR;
    static headers: Record<string, string> = {};
    upload = {} as XMLHttpRequest['upload'];
    status = 0;
    responseText = '';
    timeout = 0;
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    ontimeout: (() => void) | null = null;
    onabort: (() => void) | null = null;
    constructor() { FakeXHR.last = this; FakeXHR.headers = {}; }
    open() {}
    setRequestHeader(name: string, value: string) { FakeXHR.headers[name] = value; }
    send() {}
  }

  async function upload(token?: string) {
    vi.resetModules();
    vi.stubGlobal('window', {
      location: { protocol: 'http:', hostname: 'localhost', pathname: '/', search: '', hash: '' },
      sessionStorage: { getItem: () => null, setItem: () => {} },
      history: { replaceState: () => {} },
      ...(token ? { __QUICKSCOPE_TOKEN__: token } : {}),
    });
    vi.stubGlobal('XMLHttpRequest', FakeXHR);
    vi.stubGlobal('performance', { now: () => 0 });
    vi.stubGlobal('FormData', class { append() {} });
    const api = await import('./api');
    const done = api.uploadFile(new File(['x'], 'run.xrk'));
    FakeXHR.last.status = 200;
    FakeXHR.last.responseText = '{"sessionId":"s1"}';
    FakeXHR.last.onload?.();
    await done;
    return FakeXHR.headers;
  }

  it('sets the token header on the upload', async () => {
    expect(await upload('tok-up')).toMatchObject({ 'X-QuickScope-Token': 'tok-up' });
  });

  it('sets no token header when there is none', async () => {
    expect(await upload()).toEqual({});
  });
});
