// @vitest-environment jsdom
import '../test/dom-setup';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LocalSession, SyncStatus } from '../lib/api';

function make(over: Partial<LocalSession>): LocalSession {
  return {
    id: 'x', aim_session_id: 'run', filename: 'run.xrk', local_path: '/x/run.xrk', track_name: '', driver_name: '',
    vehicle_name: '', recorded_at: null, duration_s: 60, lap_count: 0, source: 'manual_upload',
    created_at: '2026-10-01T00:00:00+00:00', updated_at: '2026-10-01T00:00:00+00:00',
    sha256: 'a'.repeat(64), remote_rev: null, dirty: [], upload_requested: false, pending_delete: false, ...over,
  };
}

const STATES: Record<string, LocalSession> = {
  local_only: make({ id: 'local', aim_session_id: 'Local one', sync_state: 'local_only' }),
  queued: make({ id: 'queued', aim_session_id: 'Queued one', sync_state: 'queued', upload_requested: true }),
  synced: make({ id: 'synced', aim_session_id: 'Synced one', sync_state: 'synced', remote_rev: 3 }),
  edited: make({ id: 'edited', aim_session_id: 'Edited one', sync_state: 'edited', remote_rev: 4, dirty: ['notes'] }),
  on_server: make({ id: 'remote', aim_session_id: 'Remote one', sync_state: 'on_server', remote_rev: 5, local_path: null }),
  missing: make({ id: 'missing', aim_session_id: 'Missing one', sync_state: 'missing', local_path: null }),
  deleting: make({ id: 'deleting', aim_session_id: 'Deleting one', sync_state: 'deleting', remote_rev: 6, pending_delete: true }),
};

function status(over: Partial<SyncStatus> = {}): SyncStatus {
  return { configured: true, signed_in: true, user: { login: 'pat', role: 'member' }, state: 'idle', last_sync: 'T1',
    queued_uploads: 0, notices: [], ...over };
}

const api = vi.hoisted(() => ({
  listSessions: vi.fn(),
  loadSession: vi.fn(),
  deleteSession: vi.fn(),
  deleteForTeam: vi.fn(),
  uploadToTeam: vi.fn(),
  getSyncStatus: vi.fn(),
  getLibraryStatus: vi.fn(),
  renameSession: vi.fn(),
  patchSession: vi.fn(),
  getAimStatus: vi.fn(),
  uploadFile: vi.fn(),
  fetchUploadLog: vi.fn(),
  fetchAimPullLog: vi.fn(),
  fetchGPSPreview: vi.fn(),
  addToThisComputer: vi.fn(),
  syncNow: vi.fn(),
  patchSessionMetadata: vi.fn(),
  getTeamLog: vi.fn(),
}));
vi.mock('../lib/api', async (importOriginal) => ({ ...(await importOriginal<object>()), ...api }));

import { SessionBrowser } from './SessionBrowser';

let confirmSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  api.listSessions.mockResolvedValue(Object.values(STATES));
  api.getSyncStatus.mockResolvedValue(status());
  api.getLibraryStatus.mockResolvedValue({ state: 'ready', done: 0, total: 0 });
  api.getAimStatus.mockResolvedValue({ connected: false, device: null });
  api.fetchUploadLog.mockResolvedValue([]);
  api.fetchAimPullLog.mockResolvedValue([]);
  api.fetchGPSPreview.mockResolvedValue(null);
  api.uploadToTeam.mockResolvedValue({ queued: [], skipped: [] });
  api.deleteSession.mockResolvedValue(undefined);
  api.deleteForTeam.mockResolvedValue({});
  api.loadSession.mockResolvedValue({ metadata: {}, channels: [] });
  api.addToThisComputer.mockResolvedValue({});
  api.syncNow.mockResolvedValue(undefined);
  api.patchSessionMetadata.mockResolvedValue({});
  api.getTeamLog.mockResolvedValue({ entries: [], more: false });
  confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.useRealTimers();
  confirmSpy.mockRestore();
});

function renderBrowser(onSessionLoaded = vi.fn()) {
  render(<SessionBrowser onSessionLoaded={onSessionLoaded} onOpenSettings={() => {}} onOpenLive={() => {}} theme="dark" onToggleTheme={() => {}} />);
  return onSessionLoaded;
}

const rowOf = async (name: string) => (await screen.findByText(name)).closest('[role="button"]') as HTMLElement;

const DETAILS = { event_type: 'Endurance', track_name: 'Lot', driver_name: 'Pat', vehicle_name: '', weather: '', notes: '' };

/** The upload form: fill the required details and send it. */
async function fillAndUpload() {
  const dialog = await screen.findByText(/to the team$/);
  const form = dialog.closest('.qs-dialog') as HTMLElement;
  fireEvent.change(within(form).getByLabelText('Event type'), { target: { value: 'Endurance' } });
  fireEvent.change(within(form).getByLabelText('Track'), { target: { value: 'Lot' } });
  fireEvent.change(within(form).getByLabelText('Driver'), { target: { value: 'Pat' } });
  fireEvent.click(within(form).getByRole('button', { name: 'Upload' }));
}

async function fillAndSave() {
  const form = (await screen.findByText('Edit session details')).closest('.qs-dialog') as HTMLElement;
  fireEvent.change(within(form).getByLabelText('Event type'), { target: { value: 'Testing' } });
  fireEvent.change(within(form).getByLabelText('Track'), { target: { value: 'Lot' } });
  fireEvent.change(within(form).getByLabelText('Driver'), { target: { value: 'Pat' } });
  fireEvent.change(within(form).getByLabelText('Weather'), { target: { value: 'Wet' } });
  fireEvent.click(within(form).getByRole('button', { name: 'Save' }));
}

const openTeamTab = async () => fireEvent.click(await screen.findByRole('tab', { name: 'Team database' }));

describe('SessionBrowser sync badges', () => {
  it('shows a badge for each sync state', async () => {
    renderBrowser();
    const expected: Record<string, string> = {
      'Local one': 'Local only', 'Queued one': 'Queued to upload', 'Synced one': 'Synced', 'Edited one': 'Edited',
      'Missing one': 'Missing file', 'Deleting one': 'Deleting',
    };
    for (const [name, badge] of Object.entries(expected)) {
      expect(within(await rowOf(name)).getByText(badge)).toBeTruthy();
    }
  });

  it('lists only sessions on this computer; team-only ones are in the Team database tab', async () => {
    renderBrowser();
    await screen.findByText('Local one');
    expect(screen.queryByText('Remote one')).toBeNull();
    await openTeamTab();
    expect(screen.getByRole('table')).toBeTruthy();
    expect(screen.getAllByRole('row').slice(1)).toHaveLength(1);        // the one not on this computer
    fireEvent.click(screen.getByLabelText(/show logs i already have/i));
    expect(screen.getAllByRole('row').slice(1)).toHaveLength(4);        // everything on the server
  });

  it('has no tabs when sync is not set up', async () => {
    api.getSyncStatus.mockResolvedValue(status({ configured: false, signed_in: false, user: null, state: 'off' }));
    renderBrowser();
    await screen.findByText('Local one');
    expect(screen.queryByRole('tab')).toBeNull();
  });

  it('shows no badges or sync controls when sync is not set up', async () => {
    api.getSyncStatus.mockResolvedValue(status({ configured: false, signed_in: false, user: null, state: 'off' }));
    renderBrowser();
    await screen.findByText('Local one');
    expect(screen.queryByText('Local only')).toBeNull();
    expect(screen.queryByText('Upload to team')).toBeNull();
    expect(screen.queryByLabelText(/Select /)).toBeNull();
  });

  it('shows no sync controls when the backend has no sync status at all', async () => {
    api.getSyncStatus.mockRejectedValue(new Error('404'));
    renderBrowser();
    await screen.findByText('Local one');
    expect(screen.queryByText('Upload to team')).toBeNull();
  });
});

describe('SessionBrowser upload to team', () => {
  it('sends the selected sessions that can be uploaded and clears the selection', async () => {
    api.uploadToTeam.mockResolvedValue({ queued: ['local'], skipped: [] });
    renderBrowser();
    fireEvent.click(await screen.findByLabelText('Select Local one'));
    fireEvent.click(screen.getByLabelText('Select Synced one'));        // already on the server: not sent
    fireEvent.click(screen.getByText('Upload to team'));
    expect(api.uploadToTeam).not.toHaveBeenCalled();                   // the details form comes first
    await fillAndUpload();
    await waitFor(() => expect(api.uploadToTeam).toHaveBeenCalledWith(['local'], DETAILS));
    await waitFor(() => expect((screen.getByLabelText('Select Local one') as HTMLInputElement).checked).toBe(false));
    expect(screen.queryByText(/to the team$/)).toBeNull();              // the form closed
    expect(api.listSessions.mock.calls.length).toBeGreaterThan(1);       // the list refreshes
  });

  it('is disabled until something that can be uploaded is selected', async () => {
    renderBrowser();
    const button = (await screen.findByText('Upload to team')).closest('button') as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    fireEvent.click(screen.getByLabelText('Select Synced one'));
    expect(button.disabled).toBe(true);
    fireEvent.click(screen.getByLabelText('Select Local one'));
    expect(button.disabled).toBe(false);
  });

  it('is disabled when signed out and says why', async () => {
    api.getSyncStatus.mockResolvedValue(status({ signed_in: false, user: null, state: 'signed_out' }));
    renderBrowser();
    const button = (await screen.findByText('Upload to team')).closest('button') as HTMLButtonElement;
    fireEvent.click(await screen.findByLabelText('Select Local one'));
    expect(button.disabled).toBe(true);
    expect(button.title).toMatch(/sign in/i);
    expect(api.uploadToTeam).not.toHaveBeenCalled();
  });

  it('has a per-row upload button for sessions that are local only', async () => {
    renderBrowser();
    const row = await rowOf('Local one');
    fireEvent.click(within(row).getByTitle('Upload to team'));
    await fillAndUpload();
    await waitFor(() => expect(api.uploadToTeam).toHaveBeenCalledWith(['local'], DETAILS));
    expect(within(await rowOf('Synced one')).queryByTitle('Upload to team')).toBeNull();
  });

  it('shows the reason when the upload request is refused, in the form', async () => {
    api.uploadToTeam.mockRejectedValue(new Error('Sign in to the team server first.'));
    renderBrowser();
    fireEvent.click(await screen.findByLabelText('Select Local one'));
    fireEvent.click(screen.getByText('Upload to team'));
    await fillAndUpload();
    expect(await screen.findByText('Sign in to the team server first.')).toBeTruthy();
    expect(screen.getByText(/to the team$/)).toBeTruthy();
  });

  it('mentions sessions that were skipped', async () => {
    api.uploadToTeam.mockResolvedValue({ queued: [], skipped: ['local'] });
    renderBrowser();
    fireEvent.click(await screen.findByLabelText('Select Local one'));
    fireEvent.click(screen.getByText('Upload to team'));
    await fillAndUpload();
    expect(await screen.findByText(/1 session couldn't be queued/i)).toBeTruthy();
  });
});

describe('SessionBrowser the two deletes', () => {
  it('remove from laptop on a synced row says it stays on the server and calls the local delete', async () => {
    renderBrowser();
    fireEvent.click(within(await rowOf('Synced one')).getByTitle('Remove from this laptop'));
    expect(confirmSpy).toHaveBeenCalledWith(expect.stringMatching(/stays on the team server/i));
    await waitFor(() => expect(api.deleteSession).toHaveBeenCalledWith('synced'));
    expect(api.deleteForTeam).not.toHaveBeenCalled();
  });

  it('delete on a local-only row keeps the old wording and is a real delete', async () => {
    renderBrowser();
    fireEvent.click(within(await rowOf('Local one')).getByTitle('Delete'));
    expect(confirmSpy).toHaveBeenCalledWith('Delete this session from local storage?');
    await waitFor(() => expect(api.deleteSession).toHaveBeenCalledWith('local'));
  });

  it('does nothing when the confirmation is cancelled', async () => {
    confirmSpy.mockReturnValue(false);
    renderBrowser();
    fireEvent.click(within(await rowOf('Synced one')).getByTitle('Remove from this laptop'));
    expect(api.deleteSession).not.toHaveBeenCalled();
  });

  it('hides delete for team from members', async () => {
    renderBrowser();
    await screen.findByText('Synced one');
    expect(screen.queryByTitle('Delete for team')).toBeNull();
  });

  it('shows delete for team to admins only on sessions that are on the server', async () => {
    api.getSyncStatus.mockResolvedValue(status({ user: { login: 'ada', role: 'admin' } }));
    renderBrowser();
    expect(within(await rowOf('Synced one')).getByTitle('Delete for team')).toBeTruthy();
    expect(within(await rowOf('Local one')).queryByTitle('Delete for team')).toBeNull();
    expect(within(await rowOf('Queued one')).queryByTitle('Delete for team')).toBeNull();
  });

  it('delete for team explains that nobody’s files are deleted, then calls the team delete', async () => {
    api.getSyncStatus.mockResolvedValue(status({ user: { login: 'ada', role: 'admin' } }));
    renderBrowser();
    fireEvent.click(within(await rowOf('Synced one')).getByTitle('Delete for team'));
    expect(confirmSpy).toHaveBeenCalledWith(expect.stringMatching(/whole team.*keep.*local only/is));
    await waitFor(() => expect(api.deleteForTeam).toHaveBeenCalledWith('synced'));
    expect(api.deleteSession).not.toHaveBeenCalled();
  });

  it('shows why a team delete was refused', async () => {
    api.getSyncStatus.mockResolvedValue(status({ user: { login: 'ada', role: 'admin' } }));
    api.deleteForTeam.mockRejectedValue(new Error('Only team admins can delete a session for the whole team.'));
    renderBrowser();
    fireEvent.click(within(await rowOf('Synced one')).getByTitle('Delete for team'));
    expect(await screen.findByText(/Only team admins can delete/)).toBeTruthy();
  });
});

describe('SessionBrowser team log tab', () => {
  it('is not offered to members', async () => {
    renderBrowser();
    await screen.findByRole('tab', { name: 'Team database' });
    expect(screen.queryByRole('tab', { name: 'Team log' })).toBeNull();
  });

  it('is offered to admins, and left when the admin role goes away', async () => {
    api.getSyncStatus.mockResolvedValue(status({ user: { login: 'ada', role: 'admin' } }));
    renderBrowser();
    fireEvent.click(await screen.findByRole('tab', { name: 'Team log' }));
    expect(await screen.findByText('No activity yet.')).toBeTruthy();
    api.getSyncStatus.mockResolvedValue(status());
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    await waitFor(() => expect(screen.getByRole('tab', { name: 'My sessions' }).getAttribute('aria-selected')).toBe('true'));
    expect(screen.queryByText('No activity yet.')).toBeNull();
  });

  it('keeps an admin on the log when one status check fails', async () => {
    api.getSyncStatus.mockResolvedValue(status({ user: { login: 'ada', role: 'admin' } }));
    renderBrowser();
    fireEvent.click(await screen.findByRole('tab', { name: 'Team log' }));
    api.getSyncStatus.mockRejectedValue(new Error('timeout'));
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    expect(screen.getByRole('tab', { name: 'Team log' }).getAttribute('aria-selected')).toBe('true');
  });
});

describe('SessionBrowser opening and polling', () => {
  it('adds a team session to this computer from the Team database tab', async () => {
    renderBrowser();
    await openTeamTab();
    const remote = screen.getAllByRole('row').find(r => r.getAttribute('data-file') === 'run.xrk' && within(r).queryByText('Add to this computer'))!;
    const lists = api.listSessions.mock.calls.length;
    fireEvent.click(within(remote).getByRole('button', { name: /add to this computer/i }));
    await waitFor(() => expect(api.addToThisComputer).toHaveBeenCalledWith('remote'));
    await waitFor(() => expect(api.listSessions.mock.calls.length).toBeGreaterThan(lists));
    expect(api.loadSession).not.toHaveBeenCalled();
  });

  it('shows why a team session could not be added', async () => {
    api.addToThisComputer.mockRejectedValue(new Error("Can't reach the team server to download this session. Connect to the internet and try again."));
    renderBrowser();
    await openTeamTab();
    fireEvent.click(screen.getAllByRole('button', { name: /add to this computer/i })[0]);
    expect(await screen.findByText(/Connect to the internet and try again/)).toBeTruthy();
  });

  it('adds selected logs one at a time, reports failures and offers My sessions', async () => {
    api.listSessions.mockResolvedValue([
      make({ id: 'r1', filename: 'one.xrk', sync_state: 'on_server', remote_rev: 1, local_path: null }),
      make({ id: 'r2', filename: 'two.xrk', sync_state: 'on_server', remote_rev: 2, local_path: null }),
    ]);
    api.addToThisComputer.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error('two.xrk failed'));
    renderBrowser();
    await openTeamTab();
    fireEvent.click(await screen.findByLabelText('Select one.xrk'));
    fireEvent.click(screen.getByLabelText('Select two.xrk'));
    fireEvent.click(screen.getByRole('button', { name: /add selected/i }));
    expect(await screen.findByText('Added to My sessions')).toBeTruthy();
    expect(api.addToThisComputer.mock.calls.map(c => c[0]).sort()).toEqual(['r1', 'r2']);
    expect(screen.getByText(/two\.xrk failed/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'View' }));
    expect(screen.getByRole('tab', { name: 'My sessions' }).getAttribute('aria-selected')).toBe('true');
  });

  it('edits a team session’s details through the form', async () => {
    api.listSessions.mockResolvedValue([{ ...STATES.synced, uploaded_by: 'pat' }]);
    renderBrowser();
    await openTeamTab();
    fireEvent.click(screen.getByLabelText(/show logs i already have/i));
    fireEvent.click(screen.getByRole('button', { name: /edit details/i }));
    await fillAndSave();
    await waitFor(() => expect(api.patchSessionMetadata).toHaveBeenCalledWith('synced', expect.objectContaining({ weather: 'Wet' })));
  });

  it('refresh asks the backend to check the team server', async () => {
    renderBrowser();
    await openTeamTab();
    fireEvent.click(screen.getByRole('button', { name: /refresh/i }));
    await waitFor(() => expect(api.syncNow).toHaveBeenCalled());
  });

  it('checks the team server as soon as the window regains focus', async () => {
    renderBrowser();
    await screen.findByText('Local one');
    await waitFor(() => expect(screen.getByRole('tab', { name: 'Team database' })).toBeTruthy());
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    expect(api.syncNow).toHaveBeenCalled();
  });

  it('does not ask for a check on focus when signed out', async () => {
    api.getSyncStatus.mockResolvedValue(status({ signed_in: false, user: null, state: 'signed_out' }));
    renderBrowser();
    await screen.findByText('Local one');
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    expect(api.syncNow).not.toHaveBeenCalled();
  });

  it('does not poll for sync status when sync is not set up', async () => {
    vi.useFakeTimers();
    api.getSyncStatus.mockResolvedValue(status({ configured: false, signed_in: false, user: null, state: 'off' }));
    renderBrowser();
    await act(async () => { await vi.advanceTimersByTimeAsync(31_000); });
    expect(api.getSyncStatus).toHaveBeenCalledTimes(1);
  });

  it('checks again when the window regains focus, so setting up sync shows up without polling', async () => {
    api.getSyncStatus.mockResolvedValue(status({ configured: false, signed_in: false, user: null, state: 'off' }));
    renderBrowser();
    await screen.findByText('Local one');
    api.getSyncStatus.mockResolvedValue(status());
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    expect(await screen.findByText('Local only')).toBeTruthy();
  });

  it('polls every five seconds when set up, and reloads the list when a sync has finished', async () => {
    vi.useFakeTimers();
    renderBrowser();
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    const lists = api.listSessions.mock.calls.length;
    api.getSyncStatus.mockResolvedValue(status({ last_sync: 'T2' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(5_100); });
    expect(api.getSyncStatus.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(api.listSessions.mock.calls.length).toBeGreaterThan(lists);
  });

  it('does not reload the list when nothing synced', async () => {
    vi.useFakeTimers();
    renderBrowser();
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    const lists = api.listSessions.mock.calls.length;
    await act(async () => { await vi.advanceTimersByTimeAsync(11_000); });
    expect(api.listSessions.mock.calls.length).toBe(lists);
  });
});
