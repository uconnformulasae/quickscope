// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { UploadDetailsDialog } from './UploadDetailsDialog';

afterEach(cleanup);

const suggestions = { tracks: ['Lot', 'Lime Rock'], drivers: ['Pat'], cars: ['CT17'] };

function open(props: Partial<Parameters<typeof UploadDetailsDialog>[0]> = {}) {
  const onSubmit = vi.fn(async () => {});
  const onClose = vi.fn();
  render(
    <UploadDetailsDialog
      mode="upload" count={1} initial={{}} suggestions={suggestions}
      onSubmit={onSubmit} onClose={onClose} {...props}
    />,
  );
  return { onSubmit, onClose };
}

const field = (label: string) => screen.getByLabelText(label, { exact: false }) as HTMLInputElement | HTMLSelectElement;

describe('UploadDetailsDialog', () => {
  it('will not upload until event type, track and driver are filled in', async () => {
    const { onSubmit } = open();
    const upload = screen.getByRole('button', { name: /upload/i }) as HTMLButtonElement;
    expect(upload.disabled).toBe(true);
    expect(screen.getByText(/event type, track and driver are required/i)).toBeTruthy();

    fireEvent.change(field('Event type'), { target: { value: 'Endurance' } });
    fireEvent.change(field('Track'), { target: { value: 'Lot' } });
    expect(upload.disabled).toBe(true);
    fireEvent.change(field('Driver'), { target: { value: '  ' } });
    expect(upload.disabled).toBe(true);
    fireEvent.change(field('Driver'), { target: { value: 'Pat' } });
    expect(upload.disabled).toBe(false);

    fireEvent.change(field('Car'), { target: { value: 'CT17' } });
    fireEvent.change(field('Weather'), { target: { value: 'Wet' } });
    fireEvent.change(field('Notes'), { target: { value: 'new wing' } });
    fireEvent.click(upload);
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith({
      event_type: 'Endurance', track_name: 'Lot', driver_name: 'Pat',
      vehicle_name: 'CT17', weather: 'Wet', notes: 'new wing',
    }));
  });

  it('offers the listed event types and weather, and your own', () => {
    open();
    const events = Array.from((field('Event type') as HTMLSelectElement).options).map(o => o.value);
    expect(events).toEqual(['', 'Endurance', 'Autocross', 'Acceleration', 'Skidpad', 'Testing', 'Other', '__own__']);
    const weather = Array.from((field('Weather') as HTMLSelectElement).options).map(o => o.value);
    expect(weather).toEqual(['', 'Dry', 'Damp', 'Wet', '__own__']);
  });

  const REQUIRED = { track_name: 'Lot', driver_name: 'Pat' };
  const pickOwn = (label: string) => fireEvent.change(field(label), { target: { value: '__own__' } });

  it('lets you type your own event type and cleans it', async () => {
    const { onSubmit } = open({ initial: REQUIRED });
    pickOwn('Event type');
    const own = screen.getByLabelText('Your own event type') as HTMLInputElement;
    expect((screen.getByRole('button', { name: /upload/i }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(own, { target: { value: '  Drag\u200b   race ' } });
    expect(own.value).toBe('Drag race ');
    fireEvent.click(screen.getByRole('button', { name: /upload/i }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ event_type: 'Drag race' })));
  });

  it('refuses characters that are not allowed and says why', () => {
    open({ initial: { ...REQUIRED, event_type: 'Testing' } });
    pickOwn('Weather');
    fireEvent.change(screen.getByLabelText('Your own weather'), { target: { value: '<b>' } });
    expect(screen.getByText(/start with a letter or number/i)).toBeTruthy();
    expect((screen.getByRole('button', { name: /upload/i }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('uses the listed spelling when you type a value that exists', async () => {
    const { onSubmit } = open({ initial: REQUIRED });
    pickOwn('Event type');
    fireEvent.change(screen.getByLabelText('Your own event type'), { target: { value: 'skidpad' } });
    fireEvent.click(screen.getByRole('button', { name: /upload/i }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ event_type: 'Skidpad' })));
  });

  it('lists values the team added before, including this session’s', () => {
    open({ initial: { event_type: 'Brake test' }, suggestions: { ...suggestions, eventTypes: ['Drag race'], weathers: ['Snow'] } });
    const values = (label: string) => Array.from((field(label) as HTMLSelectElement).options).map(o => o.value);
    expect(values('Event type')).toEqual(expect.arrayContaining(['Drag race', 'Brake test']));
    expect(values('Weather')).toContain('Snow');
    expect(field('Event type').value).toBe('Brake test');
  });

  it('suggests names already used by the team', () => {
    open();
    const list = document.getElementById(field('Track').getAttribute('list')!)!;
    expect(Array.from(list.querySelectorAll('option')).map(o => o.getAttribute('value'))).toEqual(['Lot', 'Lime Rock']);
  });

  it('starts from the session’s existing details', () => {
    open({ initial: { event_type: 'Skidpad', track_name: 'Lot', driver_name: 'Sam' } });
    expect(field('Event type').value).toBe('Skidpad');
    expect(field('Driver').value).toBe('Sam');
    expect((screen.getByRole('button', { name: /upload/i }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('says how many sessions get these details', () => {
    open({ count: 3 });
    expect(screen.getByText('Upload 3 sessions to the team')).toBeTruthy();
    expect(screen.getByText(/go on all 3 sessions/)).toBeTruthy();
  });

  it('shows the error when the upload is refused and stays open', async () => {
    const onSubmit = vi.fn(async () => { throw new Error('Driver is required to upload run.xrk.'); });
    const { onClose } = open({ onSubmit, initial: { event_type: 'Testing', track_name: 'Lot', driver_name: 'Pat' } });
    fireEvent.click(screen.getByRole('button', { name: /upload/i }));
    expect(await screen.findByText('Driver is required to upload run.xrk.')).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('in edit mode the button saves', () => {
    open({ mode: 'edit', initial: { event_type: 'Testing', track_name: 'Lot', driver_name: 'Pat' } });
    expect(screen.getByRole('button', { name: /save/i })).toBeTruthy();
  });
});
