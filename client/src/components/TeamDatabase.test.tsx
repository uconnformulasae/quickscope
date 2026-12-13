// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TeamDatabase } from './TeamDatabase';
import type { LocalSession, TeamUser } from '../lib/api';

afterEach(cleanup);

function s(over: Partial<LocalSession>): LocalSession {
  return {
    id: 'id', aim_session_id: '', filename: 'run.xrk', local_path: null, track_name: '', driver_name: '',
    vehicle_name: '', recorded_at: null, duration_s: 0, lap_count: 0, source: 'manual_upload',
    created_at: '2026-10-01T00:00:00Z', updated_at: '2026-10-01T00:00:00Z', remote_rev: 1, sha256: 'x',
    sync_state: 'on_server', event_type: '', weather: '', uploaded_by: 'sam', notes: '', ...over,
  };
}

const sessions = [
  s({ id: 'endu', filename: 'endu.xrz', event_type: 'Endurance', track_name: 'Lot', driver_name: 'Pat',
      vehicle_name: 'CT17', weather: 'Wet', recorded_at: '2026-11-02T10:00:00', notes: 'rear wing v2', uploaded_by: 'pat' }),
  s({ id: 'skid', filename: 'skid.xrz', event_type: 'Skidpad', track_name: 'Lime Rock', driver_name: 'Sam',
      weather: 'Dry', recorded_at: '2026-10-05T10:00:00', sync_state: 'synced', local_path: '/x' }),
  s({ id: 'old', filename: 'old.xrz', recorded_at: '2026-09-01T10:00:00' }),
  s({ id: 'mine', filename: 'mine.xrz', remote_rev: null, sync_state: 'local_only' }),
];

function show(user: TeamUser | null = { login: 'pat', role: 'member' }, props = {}) {
  const handlers = { onAdd: vi.fn(), onOpen: vi.fn(), onEdit: vi.fn(), onRefresh: vi.fn(), onDeleteForTeam: vi.fn() };
  render(<TeamDatabase sessions={sessions} user={user} refreshing={false} lastSync={null} {...handlers} {...props} />);
  return handlers;
}

const rowNames = () => screen.getAllByRole('row').slice(1).map(r => r.getAttribute('data-file'));

const have = () => fireEvent.click(screen.getByLabelText(/show logs i already have/i));

describe('TeamDatabase', () => {
  it('lists only team sessions, newest first, with their details', () => {
    show();
    have();
    expect(rowNames()).toEqual(['endu.xrz', 'skid.xrz', 'old.xrz']);
    const endu = screen.getAllByRole('row')[1];
    for (const text of ['Endurance', 'Lot', 'Pat', 'CT17', 'Wet', 'pat']) expect(within(endu).getByText(text)).toBeTruthy();
  });

  it('marks sessions that lack event type, track or driver', () => {
    show();
    have();
    const old = screen.getAllByRole('row')[3];
    expect(within(old).getByText('Missing info')).toBeTruthy();
  });

  it('filters by event type and weather', () => {
    show();
    have();
    fireEvent.change(screen.getByLabelText('Event type filter'), { target: { value: 'Skidpad' } });
    expect(rowNames()).toEqual(['skid.xrz']);
    fireEvent.change(screen.getByLabelText('Event type filter'), { target: { value: '' } });
    fireEvent.change(screen.getByLabelText('Weather filter'), { target: { value: 'Wet' } });
    expect(rowNames()).toEqual(['endu.xrz']);
  });

  it('searches track, driver, car, notes and uploader', () => {
    show();
    have();
    const box = screen.getByLabelText('Search the team database');
    for (const [q, want] of [['lime', ['skid.xrz']], ['ct17', ['endu.xrz']], ['WING', ['endu.xrz']], ['sam', ['skid.xrz', 'old.xrz']]] as const) {
      fireEvent.change(box, { target: { value: q } });
      expect(rowNames()).toEqual(want);
    }
    fireEvent.change(box, { target: { value: 'nothing' } });
    expect(screen.getByText(/no team sessions match/i)).toBeTruthy();
  });

  it('filters by a date range', () => {
    show();
    have();
    fireEvent.change(screen.getByLabelText('From date'), { target: { value: '2026-10-01' } });
    fireEvent.change(screen.getByLabelText('To date'), { target: { value: '2026-10-31' } });
    expect(rowNames()).toEqual(['skid.xrz']);
  });

  it('sorts by a column', () => {
    show();
    have();
    fireEvent.click(screen.getByRole('button', { name: /^track/i }));
    expect(rowNames()).toEqual(['old.xrz', 'skid.xrz', 'endu.xrz']);
  });

  it('adds a session to this computer, or opens one already here', () => {
    const h = show();
    have();
    fireEvent.click(within(screen.getAllByRole('row')[1]).getByRole('button', { name: /add to this computer/i }));
    expect(h.onAdd).toHaveBeenCalledWith(['endu']);
    const skid = screen.getAllByRole('row')[2];
    expect(within(skid).getByText('On this computer')).toBeTruthy();
    fireEvent.click(within(skid).getByRole('button', { name: /open/i }));
    expect(h.onOpen).toHaveBeenCalledWith('skid');
  });

  it('lets only the uploader or an admin edit details', () => {
    show({ login: 'pat', role: 'member' });
    have();
    expect(within(screen.getAllByRole('row')[1]).queryByRole('button', { name: /edit details/i })).toBeTruthy();
    expect(within(screen.getAllByRole('row')[2]).queryByRole('button', { name: /edit details/i })).toBeNull();
    cleanup();
    show({ login: 'ada', role: 'admin' });
    have();
    expect(screen.getAllByRole('button', { name: /edit details/i })).toHaveLength(3);
  });

  it('offers delete for team to admins only', () => {
    show({ login: 'pat', role: 'member' });
    expect(screen.queryAllByRole('button', { name: /delete .* for the team/i })).toHaveLength(0);
    cleanup();
    const h = show({ login: 'ada', role: 'admin' });
    fireEvent.click(within(screen.getAllByRole('row')[1]).getByRole('button', { name: /delete .* for the team/i }));
    expect(h.onDeleteForTeam).toHaveBeenCalledWith(expect.objectContaining({ id: 'endu' }));
  });

  it('has a refresh button', () => {
    const h = show();
    fireEvent.click(screen.getByRole('button', { name: /refresh/i }));
    expect(h.onRefresh).toHaveBeenCalled();
  });

  it('tells a signed-out user how to see the database', () => {
    show(null);
    expect(screen.getByText(/sign in/i)).toBeTruthy();
  });

  it('can filter by an event type or weather someone added', () => {
    show({ login: 'pat', role: 'member' }, { sessions: [...sessions, s({ id: 'drag', filename: 'drag.xrz', event_type: 'Drag race', weather: 'Snow' })] });
    fireEvent.change(screen.getByLabelText('Event type filter'), { target: { value: 'Drag race' } });
    expect(rowNames()).toEqual(['drag.xrz']);
    fireEvent.change(screen.getByLabelText('Weather filter'), { target: { value: 'Snow' } });
    expect(rowNames()).toEqual(['drag.xrz']);
  });

  it('hides logs you already have until asked', () => {
    show();
    expect(rowNames()).toEqual(['endu.xrz', 'old.xrz']);
    expect(screen.getByText('Show logs I already have (1)')).toBeTruthy();
    have();
    expect(rowNames()).toEqual(['endu.xrz', 'skid.xrz', 'old.xrz']);
  });

  it('shows the file name', () => {
    show();
    expect(within(screen.getAllByRole('row')[1]).getByText('endu.xrz')).toBeTruthy();
  });

  it('offers suggestions and applies one', () => {
    show();
    fireEvent.change(screen.getByLabelText('Search the team database'), { target: { value: 'endu' } });
    fireEvent.click(screen.getByRole('option', { name: /endurance — event/i }));
    expect(rowNames()).toEqual(['endu.xrz']);
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('chooses a suggestion with the keyboard and closes on Escape', () => {
    show();
    const box = screen.getByLabelText('Search the team database') as HTMLInputElement;
    fireEvent.change(box, { target: { value: 'endu' } });
    fireEvent.keyDown(box, { key: 'Escape' });
    expect(screen.queryByRole('listbox')).toBeNull();
    fireEvent.change(box, { target: { value: 'endur' } });
    fireEvent.keyDown(box, { key: 'ArrowDown' });
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(box.value).toBe('Endurance ');
  });

  it('adds only selected rows that are still visible', () => {
    const h = show();
    fireEvent.click(screen.getByLabelText('Select endu.xrz'));
    fireEvent.click(screen.getByLabelText('Select old.xrz'));
    fireEvent.change(screen.getByLabelText('Weather filter'), { target: { value: 'Wet' } });
    fireEvent.click(screen.getByRole('button', { name: /add selected/i }));
    expect(h.onAdd).toHaveBeenCalledWith(['endu']);
  });

  it('filters to logs with missing info', () => {
    show();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Missing info' }));
    expect(rowNames()).toEqual(['old.xrz']);
  });

  it('clears every filter', () => {
    show();
    fireEvent.change(screen.getByLabelText('Search the team database'), { target: { value: 'zzz' } });
    fireEvent.click(screen.getAllByRole('button', { name: /clear filters/i })[0]);
    expect(rowNames()).toEqual(['endu.xrz', 'old.xrz']);
  });

  it('says when you already have every log', () => {
    render(<TeamDatabase sessions={[sessions[1]]} user={{ login: 'pat', role: 'member' }} refreshing={false} lastSync={null}
      onAdd={vi.fn()} onOpen={vi.fn()} onEdit={vi.fn()} onRefresh={vi.fn()} />);
    expect(screen.getByText('You already have every log in the team database.')).toBeTruthy();
  });
});
