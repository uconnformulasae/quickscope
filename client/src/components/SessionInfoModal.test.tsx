// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LocalSession } from '../lib/api';
import { SessionInfoModal } from './SessionInfoModal';

let fetchMock: ReturnType<typeof vi.fn>;

function jsonResponse(body: unknown, status = 200) {
  return { ok: status < 400, status, statusText: '', json: async () => body } as Response;
}

const saved: LocalSession = {
  id: 's1', aim_session_id: 'run', filename: 'run.xrk', local_path: null, track_name: 'Lime Rock',
  driver_name: 'Pat', vehicle_name: 'CT16', recorded_at: null, duration_s: 65.5, lap_count: 0,
  source: 'manual_upload', created_at: '', updated_at: '', notes: 'first run',
};

const props = {
  sessionId: 's1',
  metadata: { driver: 'Driver A', vehicle: 'CT16', venue: 'Unknown', date: '19/10/2026', time: '', championship: '', sessionType: '' },
  durationMs: 65_500,
  lapCount: 0,
  fileName: 'run.xrk',
  source: 'manual_upload' as const,
};

/** Answers the modal's requests; returns the calls it saw. */
function backend(over: { patch?: (body: any) => Response; rename?: Response } = {}) {
  const calls: { method: string; path: string; body?: any }[] = [];
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    const path = String(url).replace(/^https?:\/\/[^/]+/, '');
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, path, body });
    if (method === 'GET' && path === '/api/sessions') return jsonResponse([saved]);
    if (method === 'POST' && path === '/api/sessions/s1/rename') {
      return over.rename ?? jsonResponse({ ...saved, filename: body.filename, aim_session_id: body.filename.replace(/\.xrk$/, '') });
    }
    if (method === 'PATCH' && path === '/api/sessions/s1/metadata') {
      return over.patch ? over.patch(body) : jsonResponse({ ...saved, ...body });
    }
    return jsonResponse({ detail: 'unexpected' }, 500);
  });
  return calls;
}

async function openEditor(onFileRenamed = vi.fn()) {
  render(<SessionInfoModal {...props} onClose={() => {}} onFileRenamed={onFileRenamed} />);
  await screen.findByText('Pat'); // saved values loaded
  fireEvent.click(screen.getByText('Edit'));
  return onFileRenamed;
}

beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('SessionInfoModal view', () => {
  it('shows the saved values, formatted duration and placeholders for empty fields', async () => {
    fetchMock.mockImplementation(async () => jsonResponse([{ ...saved, track_name: '', notes: '' }]));
    render(<SessionInfoModal {...props} onClose={() => {}} />);
    expect(await screen.findByText('Pat')).toBeTruthy();
    expect(screen.getByText('run.xrk')).toBeTruthy();
    expect(screen.getByText('1:05.50')).toBeTruthy();
    expect(screen.getAllByText('—').length).toBeGreaterThanOrEqual(3); // track, notes, laps
  });

  it('shows the open session’s values until the saved ones arrive, and keeps working if they never do', async () => {
    fetchMock.mockImplementation(async () => jsonResponse({ detail: 'nope' }, 500));
    render(<SessionInfoModal {...props} onClose={() => {}} />);
    expect(await screen.findByText('Driver A')).toBeTruthy();
    expect((screen.getByText('Edit') as HTMLButtonElement).disabled).toBe(true);
  });

  it('closes on Escape and backdrop click', () => {
    backend();
    const onClose = vi.fn();
    const { container } = render(<SessionInfoModal {...props} onClose={onClose} />);
    fireEvent.keyDown(window, { key: 'Escape' });
    fireEvent.click(container.firstChild as Element);
    fireEvent.click(screen.getByText('Session Info'));
    expect(onClose).toHaveBeenCalledTimes(2);
  });
});

describe('SessionInfoModal edit', () => {
  it('renames the session file through the rename route', async () => {
    const calls = backend();
    const onFileRenamed = await openEditor();
    fireEvent.change(screen.getByLabelText('Filename'), { target: { value: 'new.xrk' } });
    fireEvent.click(screen.getByText('Save'));
    await waitFor(() => expect(onFileRenamed).toHaveBeenCalledWith('new.xrk'));
    expect(calls.filter((c) => c.method === 'POST')[0].path).toBe('/api/sessions/s1/rename');
    expect(calls.some((c) => c.method === 'PATCH')).toBe(false); // nothing else changed
    expect(screen.queryByText('Save')).toBeNull();
  });

  it('saves only the changed metadata fields in one PATCH', async () => {
    const calls = backend();
    await openEditor();
    fireEvent.change(screen.getByLabelText('Driver'), { target: { value: 'Sam' } });
    fireEvent.change(screen.getByLabelText('Notes'), { target: { value: 'wet and slow\nsecond line' } });
    fireEvent.click(screen.getByText('Save'));
    await waitFor(() => expect(calls.some((c) => c.method === 'PATCH')).toBe(true));
    expect(calls.filter((c) => c.method === 'PATCH')).toHaveLength(1);
    expect(calls.find((c) => c.method === 'PATCH')!.body).toEqual({ driver_name: 'Sam', notes: 'wet and slow\nsecond line' });
    expect(calls.some((c) => c.path.endsWith('/rename'))).toBe(false);
    expect(await screen.findByText('Sam')).toBeTruthy();
  });

  it('does a rename and a metadata save together', async () => {
    const calls = backend();
    const onFileRenamed = await openEditor();
    fireEvent.change(screen.getByLabelText('Filename'), { target: { value: 'new.xrk' } });
    fireEvent.change(screen.getByLabelText('Track'), { target: { value: 'Pitt Race' } });
    fireEvent.click(screen.getByText('Save'));
    await waitFor(() => expect(calls.some((c) => c.method === 'PATCH')).toBe(true));
    expect(onFileRenamed).toHaveBeenCalledWith('new.xrk');
    expect(calls.find((c) => c.method === 'PATCH')!.body).toEqual({ track_name: 'Pitt Race' });
  });

  it('sends nothing when nothing changed', async () => {
    const calls = backend();
    await openEditor();
    fireEvent.click(screen.getByText('Save'));
    expect(calls.filter((c) => c.method !== 'GET')).toHaveLength(0);
    expect(screen.queryByText('Save')).toBeNull();
  });

  it('cancel restores the saved values', async () => {
    backend();
    await openEditor();
    fireEvent.change(screen.getByLabelText('Driver'), { target: { value: 'Someone Else' } });
    fireEvent.click(screen.getByText('Cancel'));
    expect(screen.getByText('Pat')).toBeTruthy();
    fireEvent.click(screen.getByText('Edit'));
    expect((screen.getByLabelText('Driver') as HTMLInputElement).value).toBe('Pat');
  });

  it('shows a rejected value and keeps editing', async () => {
    backend({ patch: () => jsonResponse({ detail: 'Driver name is too long (max 200 characters)' }, 422) });
    await openEditor();
    fireEvent.change(screen.getByLabelText('Driver'), { target: { value: 'x' } });
    fireEvent.click(screen.getByText('Save'));
    expect(await screen.findByText(/too long/)).toBeTruthy();
    expect(screen.getByText('Save')).toBeTruthy();
  });

  it('shows a rename error and keeps editing', async () => {
    backend({ rename: jsonResponse({ detail: 'Invalid filename' }, 400) });
    await openEditor();
    fireEvent.change(screen.getByLabelText('Filename'), { target: { value: '../x' } });
    fireEvent.click(screen.getByText('Save'));
    expect(await screen.findByText('Invalid filename')).toBeTruthy();
    expect(screen.getByText('Save')).toBeTruthy();
  });
});
