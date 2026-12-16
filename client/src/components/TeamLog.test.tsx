// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TeamLogEntry } from '../lib/api';

const api = vi.hoisted(() => ({ getTeamLog: vi.fn() }));
vi.mock('../lib/api', async (importOriginal) => ({ ...(await importOriginal<object>()), ...api }));

import { TeamLog } from './TeamLog';

afterEach(() => { cleanup(); vi.clearAllMocks(); });

const entry = (over: Partial<TeamLogEntry>): TeamLogEntry => ({
  id: 2, at: '2026-12-13T14:14:00+00:00', user: 'pat', action: 'edited', sha256: 'a', filename: 'run_012.xrk',
  changes: { notes: ['hello', 'new'], vehicle_name: ['', 'CT17'] }, ...over,
});
const gone = entry({ id: 1, user: 'ada', action: 'deleted', filename: 'old.xrk', changes: null });
const files = () => screen.queryAllByRole('row').slice(1).map(r => r.getAttribute('data-file'));

describe('TeamLog', () => {
  it('shows what changed, with the form’s field names', async () => {
    api.getTeamLog.mockResolvedValue({ entries: [entry({})], more: false });
    render(<TeamLog />);
    expect(await screen.findByText('Notes: "hello" → "new"')).toBeTruthy();
    expect(screen.getByText('Car: "" → "CT17"')).toBeTruthy();
  });

  it('filters by action and by text', async () => {
    api.getTeamLog.mockResolvedValue({ entries: [entry({}), gone], more: false });
    render(<TeamLog />);
    await screen.findByText('old.xrk');
    fireEvent.change(screen.getByLabelText('Action filter'), { target: { value: 'deleted' } });
    expect(files()).toEqual(['old.xrk']);
    fireEvent.change(screen.getByLabelText('Action filter'), { target: { value: '' } });
    fireEvent.change(screen.getByLabelText('Search the team log'), { target: { value: 'ct17' } });
    expect(files()).toEqual(['run_012.xrk']);
  });

  it('loads older entries after the last one', async () => {
    api.getTeamLog.mockResolvedValueOnce({ entries: [entry({})], more: true })
      .mockResolvedValueOnce({ entries: [gone], more: false });
    render(<TeamLog />);
    fireEvent.click(await screen.findByRole('button', { name: 'Load more' }));
    await waitFor(() => expect(files()).toEqual(['run_012.xrk', 'old.xrk']));
    expect(api.getTeamLog).toHaveBeenLastCalledWith(2);
    expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();
  });

  it('shows why the log could not be loaded', async () => {
    api.getTeamLog.mockRejectedValue(new Error('Update the team server to see the log.'));
    render(<TeamLog />);
    expect((await screen.findByRole('alert')).textContent).toContain('Update the team server');
    expect(screen.queryByText('No activity yet.')).toBeNull();
  });

  it('says when nothing has happened', async () => {
    api.getTeamLog.mockResolvedValue({ entries: [], more: false });
    render(<TeamLog />);
    expect(await screen.findByText('No activity yet.')).toBeTruthy();
  });
});
