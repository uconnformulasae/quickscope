// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SyncStatus } from '../../lib/api';
import { TeamSyncSettings } from './TeamSyncSettings';

let fetchMock: ReturnType<typeof vi.fn>;

function jsonResponse(body: unknown, status = 200) {
  return { ok: status < 400, status, statusText: '', json: async () => body } as Response;
}

function status(over: Partial<SyncStatus> = {}): SyncStatus {
  return { configured: true, signed_in: false, user: null, state: 'signed_out', last_sync: null, queued_uploads: 0, notices: [], ...over };
}

const LOGIN_URL = 'https://login.uconn.edu/cas/login?service=http%3A%2F%2Flocalhost%3A8000%2Fapi%2Fsync%2Fcas%2Fcallback%3Fstate%3Dabc';
const START = { state: 'abc', login_url: LOGIN_URL, expires_in: 600, interval: 5 };

interface World {
  settings: { sync_server_url: string };
  status: SyncStatus;
  polls: any[];                       // answers for successive sign-in polls
  putError?: string;
  deleted?: any[];
  restoreError?: string;
}

function backend(over: Partial<World> = {}) {
  const w: World = { settings: { sync_server_url: 'https://sync.example.org' }, status: status(), polls: [], ...over };
  const calls: { method: string; path: string; body?: any }[] = [];
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    const path = String(url).replace(/^https?:\/\/[^/]+/, '');
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, path, body });
    if (path === '/api/settings' && method === 'GET') return jsonResponse(w.settings);
    if (path === '/api/settings' && method === 'PUT') {
      if (w.putError) return jsonResponse({ detail: w.putError }, 400);
      w.settings = { ...w.settings, ...body };
      w.status = { ...w.status, configured: !!body.sync_server_url };
      return jsonResponse(w.settings);
    }
    if (path === '/api/sync/status') return jsonResponse(w.status);
    if (path === '/api/sync/sign-in/start') return jsonResponse(START);
    if (path === '/api/sync/sign-in/poll') {
      const next = w.polls.shift() ?? { status: 'pending', interval: 5 };
      if (next.status === 'signed_in') w.status = status({ signed_in: true, user: next.user, state: 'idle' });
      return jsonResponse(next);
    }
    if (path === '/api/sync/sign-out') { w.status = status(); return jsonResponse({ ok: true }); }
    if (path === '/api/sync/notices/clear') { w.status = { ...w.status, notices: [] }; return jsonResponse({ ok: true }); }
    if (path === '/api/sync/deleted') return jsonResponse({ sessions: w.deleted ?? [] });
    if (/^\/api\/sync\/deleted\/[0-9a-z]+\/restore$/.test(path)) {
      if (w.restoreError) return jsonResponse({ detail: w.restoreError }, 410);
      w.deleted = (w.deleted ?? []).filter((r) => !path.includes(r.sha256));
      return jsonResponse({ ok: true });
    }
    return jsonResponse({ detail: 'unexpected' }, 500);
  });
  return { calls, world: w };
}

function renderSection() {
  // Polling intervals are in seconds; 1 ms per second keeps the tests quick.
  return render(<TeamSyncSettings msPerSecond={1} statusRefreshMs={60_000} />);
}

let openSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  openSpy = vi.spyOn(window, 'open').mockReturnValue(null);
});

afterEach(() => {
  openSpy.mockRestore();
  cleanup();
  vi.unstubAllGlobals();
});

describe('TeamSyncSettings', () => {
  it('says it is not set up until an address is saved', async () => {
    backend({ settings: { sync_server_url: '' }, status: status({ configured: false, state: 'off' }) });
    renderSection();
    expect(await screen.findByText(/not set up/i)).toBeTruthy();
    expect(screen.queryByText('Sign in with UConn NetID')).toBeNull();
  });

  it('saves the address and then offers sign-in', async () => {
    const { calls } = backend({ settings: { sync_server_url: '' }, status: status({ configured: false, state: 'off' }) });
    renderSection();
    const input = await screen.findByLabelText('Team server address');
    fireEvent.change(input, { target: { value: 'https://sync.example.org' } });
    fireEvent.click(screen.getByText('Set address'));
    expect(await screen.findByText('Sign in with UConn NetID')).toBeTruthy();
    expect(calls.find((c) => c.method === 'PUT')!.body).toEqual({ sync_server_url: 'https://sync.example.org' });
  });

  it('shows the server message when the address is refused', async () => {
    backend({ settings: { sync_server_url: '' }, status: status({ configured: false, state: 'off' }),
      putError: 'Use https:// for a team server (plain http is only allowed for localhost)' });
    renderSection();
    fireEvent.change(await screen.findByLabelText('Team server address'), { target: { value: 'http://evil.example' } });
    fireEvent.click(screen.getByText('Set address'));
    expect(await screen.findByText(/Use https:\/\//)).toBeTruthy();
  });

  it('signed out: shows the sign-in button and says so', async () => {
    backend();
    renderSection();
    expect(await screen.findByText('Sign in with UConn NetID')).toBeTruthy();
    expect(screen.getByText(/not signed in/i)).toBeTruthy();
  });

  it('sign-in opens the UConn login, offers its link, and polls until signed in', async () => {
    const { calls } = backend({ polls: [
      { status: 'pending', interval: 5 }, { status: 'pending', interval: 5 },
      { status: 'signed_in', user: { login: 'pat', role: 'member' } },
    ] });
    renderSection();
    fireEvent.click(await screen.findByText('Sign in with UConn NetID'));
    const link = await screen.findByRole('link', { name: /UConn login/i });
    expect(link.getAttribute('href')).toBe(LOGIN_URL);
    expect(link.getAttribute('target')).toBe('_blank');
    expect(openSpy).toHaveBeenCalledWith(LOGIN_URL, '_blank', 'noopener');
    expect(screen.getByText(/Waiting for you to finish signing in/)).toBeTruthy();
    expect(await screen.findByText(/signed in as pat/i)).toBeTruthy();
    expect(screen.queryByRole('link', { name: /UConn login/i })).toBeNull();
    expect(calls.filter((c) => c.path === '/api/sync/sign-in/poll')).toHaveLength(3);
    expect(calls.find((c) => c.path === '/api/sync/sign-in/poll')!.body).toEqual({ state: 'abc' });
  });

  it('shows why sign-in failed and stops polling', async () => {
    const { calls } = backend({ polls: [{ status: 'error', error: "UConn didn't accept that login. Start the sign-in again." }] });
    renderSection();
    fireEvent.click(await screen.findByText('Sign in with UConn NetID'));
    expect(await screen.findByText(/UConn didn't accept that login/)).toBeTruthy();
    const before = calls.filter((c) => c.path === '/api/sync/sign-in/poll').length;
    await new Promise((r) => setTimeout(r, 30));
    expect(calls.filter((c) => c.path === '/api/sync/sign-in/poll')).toHaveLength(before);
    expect(screen.getByText('Sign in with UConn NetID')).toBeTruthy();       // can try again
  });

  it('cancel stops polling and hides the login link', async () => {
    const { calls } = backend();
    renderSection();
    fireEvent.click(await screen.findByText('Sign in with UConn NetID'));
    await screen.findByRole('link', { name: /UConn login/i });
    fireEvent.click(screen.getByText('Cancel'));
    expect(screen.queryByRole('link', { name: /UConn login/i })).toBeNull();
    const before = calls.filter((c) => c.path === '/api/sync/sign-in/poll').length;
    await new Promise((r) => setTimeout(r, 30));
    expect(calls.filter((c) => c.path === '/api/sync/sign-in/poll')).toHaveLength(before);
  });

  it('shows a refused start, such as a missing address', async () => {
    backend();
    fetchMock.mockImplementationOnce(async () => jsonResponse(status()))   // settings
      .mockImplementationOnce(async () => jsonResponse(status()));          // status
    renderSection();
    const button = await screen.findByText('Sign in with UConn NetID');
    fetchMock.mockImplementation(async () => jsonResponse({ detail: "Can't reach the team server." }, 502));
    fireEvent.click(button);
    expect(await screen.findByText("Can't reach the team server.")).toBeTruthy();
  });

  it('shows who is signed in, their role and the upload queue', async () => {
    backend({ status: status({ signed_in: true, user: { login: 'ada', role: 'admin' }, state: 'idle',
      last_sync: '2026-12-02T10:00:00+00:00', queued_uploads: 2 }) });
    renderSection();
    expect(await screen.findByText('Signed in as ada (admin)')).toBeTruthy();
    expect(screen.getByText(/2 waiting to upload/i)).toBeTruthy();
    expect(screen.queryByText('Sign in with UConn NetID')).toBeNull();
  });

  it('sign-out calls the route and goes back to signed out', async () => {
    const { calls } = backend({ status: status({ signed_in: true, user: { login: 'ada', role: 'member' }, state: 'idle' }) });
    renderSection();
    fireEvent.click(await screen.findByText('Sign out'));
    expect(await screen.findByText('Sign in with UConn NetID')).toBeTruthy();
    expect(calls.some((c) => c.path === '/api/sync/sign-out' && c.method === 'POST')).toBe(true);
  });

  it('shows and dismisses notices', async () => {
    const { calls } = backend({ status: status({ signed_in: true, user: { login: 'ada', role: 'member' }, state: 'idle',
      notices: ["You don't have permission to delete run.xrk for the team."] }) });
    renderSection();
    expect(await screen.findByText(/don't have permission to delete run\.xrk/)).toBeTruthy();
    fireEvent.click(screen.getByText('Dismiss'));
    await waitFor(() => expect(screen.queryByText(/don't have permission/)).toBeNull());
    expect(calls.some((c) => c.path === '/api/sync/notices/clear')).toBe(true);
  });

  it('asks the user to update when this build is too old', async () => {
    backend({ status: status({ signed_in: true, user: { login: 'ada', role: 'member' }, state: 'update_required' }) });
    renderSection();
    expect(await screen.findByText('Update QuickScope to keep syncing')).toBeTruthy();
  });

  it('says when the team server cannot be reached', async () => {
    backend({ status: status({ signed_in: true, user: { login: 'ada', role: 'member' }, state: 'offline' }) });
    renderSection();
    expect(await screen.findByText(/can't reach the team server/i)).toBeTruthy();
  });

  it('keeps working if the status cannot be read', async () => {
    fetchMock.mockImplementation(async () => jsonResponse({ detail: 'nope' }, 500));
    renderSection();
    expect(await screen.findByLabelText('Team server address')).toBeTruthy();
  });

  it('stops polling when the section goes away', async () => {
    const { calls } = backend();
    const { unmount } = renderSection();
    fireEvent.click(await screen.findByText('Sign in with UConn NetID'));
    await screen.findByRole('link', { name: /UConn login/i });
    unmount();
    const before = calls.filter((c) => c.path === '/api/sync/sign-in/poll').length;
    await new Promise((r) => setTimeout(r, 30));
    expect(calls.filter((c) => c.path === '/api/sync/sign-in/poll')).toHaveLength(before);
  });
});

describe('TeamSyncSettings: deleted sessions', () => {
  const admin = () => status({ signed_in: true, user: { login: 'ada', role: 'admin' }, state: 'idle' });
  const gone = (over: Record<string, unknown> = {}) => ({
    sha256: 'abc123', filename: 'endurance.xrk', track_name: 'Lime Rock', driver_name: 'Pat',
    deleted_at: '2026-12-01T10:00:00+00:00', restorable: true, ...over,
  });
  const open = async () => fireEvent.click(await screen.findByRole('button', { name: 'Show deleted sessions' }));

  it('is not offered to a member', async () => {
    backend({ status: status({ signed_in: true, user: { login: 'pat', role: 'member' }, state: 'idle' }) });
    renderSection();
    await screen.findByText('Signed in as pat (member)');
    expect(screen.queryByRole('button', { name: 'Show deleted sessions' })).toBeNull();
  });

  it('lists them for an admin and restores one', async () => {
    const { calls } = backend({ status: admin(), deleted: [gone()] });
    renderSection();
    await open();
    expect(await screen.findByText('endurance.xrk')).toBeTruthy();
    expect(screen.getByText(/Lime Rock · Pat · deleted/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Restore endurance.xrk' }));
    expect(await screen.findByText(/Restored endurance\.xrk/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Restore endurance.xrk' })).toBeNull();
    expect(calls.some((c) => c.method === 'POST' && c.path === '/api/sync/deleted/abc123/restore')).toBe(true);
  });

  it('says when nothing has been deleted', async () => {
    backend({ status: admin(), deleted: [] });
    renderSection();
    await open();
    expect(await screen.findByText('Nothing has been deleted.')).toBeTruthy();
  });

  it('offers no restore once the file is gone from the server', async () => {
    backend({ status: admin(), deleted: [gone({ restorable: false })] });
    renderSection();
    await open();
    expect(await screen.findByText('File no longer on the server')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Restore endurance.xrk' })).toBeNull();
  });

  it('shows why a restore failed and keeps the row', async () => {
    backend({ status: admin(), deleted: [gone()], restoreError: 'Its file is no longer on the server.' });
    renderSection();
    await open();
    fireEvent.click(await screen.findByRole('button', { name: 'Restore endurance.xrk' }));
    expect(await screen.findByText('Its file is no longer on the server.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Restore endurance.xrk' })).toBeTruthy();
  });

  it('hides the list again', async () => {
    backend({ status: admin(), deleted: [gone()] });
    renderSection();
    await open();
    await screen.findByText('endurance.xrk');
    fireEvent.click(screen.getByRole('button', { name: 'Hide deleted sessions' }));
    expect(screen.queryByText('endurance.xrk')).toBeNull();
  });
});
