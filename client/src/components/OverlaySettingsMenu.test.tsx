// @vitest-environment jsdom
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { OverlaySettingsMenu } from './OverlaySettingsMenu';
import type { OverlayItem, SourceChannel } from '../lib/overlayItems';
import { DEFAULT_OVERLAY_SETTING, type OverlaySettings } from '../lib/overlaySettings';
import type { OverlaySource } from '../lib/overlaySource';
import type { VideoOverlay } from '../lib/useVideoOverlay';
import type { OverlayChannel } from '../lib/videoOverlay';

const rpm: OverlayChannel = {
  id: 1,
  label: 'RPM',
  unit: 'rpm',
  color: '#f00',
  samples: [{ timestamp: 0, value: 1200 }, { timestamp: 1000, value: 11800 }],
};

const logChannels: SourceChannel[] = [
  { id: 1, name: 'RPM', label: 'Engine Speed', units: 'rpm', color: '#f00', hasData: true, isOpen: true },
  { id: 2, name: 'LateralAcc', label: 'Lateral G', units: 'g', color: '#0f0', hasData: true, isOpen: false, role: 'lat_accel' },
  { id: 3, name: 'Empty', label: 'Empty', units: '', color: '#00f', hasData: false, isOpen: false },
];

function fakeOverlay(settings: OverlaySettings, items: OverlayItem[]) {
  return {
    settings: { settings, update: vi.fn(), reset: vi.fn(), replaceAll: vi.fn() },
    layout: { layouts: {}, setLayout: vi.fn(), resetLayouts: vi.fn(), replaceAll: vi.fn() },
    items: { items, addItem: vi.fn(), removeItem: vi.fn(), setItemChannel: vi.fn(), replaceAll: vi.fn() },
    presets: { saved: {}, save: vi.fn(), apply: vi.fn(), applyBuiltIn: vi.fn(), remove: vi.fn() },
  } satisfies VideoOverlay;
}

function openMenu(settings: OverlaySettings = {}, items: OverlayItem[] = []) {
  const overlay = fakeOverlay(settings, items);
  const toggleChannel = vi.fn();
  const source: OverlaySource = {
    sessionKey: 's1', channels: logChannels, seriesFor: () => null, ensureLoaded: vi.fn(), toggleChannel, laps: [], loadGps: vi.fn(),
  };
  render(<OverlaySettingsMenu channels={[rpm]} overlay={overlay} source={source} />);
  fireEvent.click(screen.getByRole('button', { name: 'Overlay settings' }));
  return { overlay, onChange: overlay.settings.update, onReset: overlay.settings.reset, toggleChannel };
}

describe('OverlaySettingsMenu', () => {
  it('renames a channel on the video', () => {
    const { onChange } = openMenu();
    fireEvent.change(screen.getByLabelText('Name shown for RPM'), { target: { value: 'Engine' } });
    expect(onChange).toHaveBeenCalledWith('RPM', { name: 'Engine' });
  });

  it('switches a channel to another style', () => {
    const { onChange } = openMenu();
    fireEvent.change(screen.getByLabelText('How RPM shows'), { target: { value: 'lights' } });
    expect(onChange).toHaveBeenCalledWith('RPM', { style: 'lights' });
  });

  it('shows the data range as the ring bounds until you type your own', () => {
    openMenu({ RPM: { ...DEFAULT_OVERLAY_SETTING, style: 'ring' } });
    expect(screen.getByLabelText('Min for RPM').getAttribute('placeholder')).toBe('1200 (data)');
    expect(screen.getByLabelText('Max for RPM').getAttribute('placeholder')).toBe('11800 (data)');
  });

  it('saves a typed bound, and blank goes back to the data', () => {
    const { onChange } = openMenu({ RPM: { ...DEFAULT_OVERLAY_SETTING, style: 'ring', max: 16000 } });
    const max = screen.getByLabelText('Max for RPM');
    fireEvent.change(max, { target: { value: '14000' } });
    fireEvent.keyDown(max, { key: 'Enter' });
    expect(onChange).toHaveBeenLastCalledWith('RPM', { max: 14000 });

    fireEvent.change(max, { target: { value: '' } });
    fireEvent.blur(max);
    expect(onChange).toHaveBeenLastCalledWith('RPM', { max: null });
  });

  it('puts the saved bound back when the text is not a number', () => {
    const { onChange } = openMenu({ RPM: { ...DEFAULT_OVERLAY_SETTING, style: 'ring', max: 16000 } });
    const max = screen.getByLabelText('Max for RPM') as HTMLInputElement;
    fireEvent.change(max, { target: { value: 'lots' } });
    fireEvent.blur(max);
    expect(onChange).not.toHaveBeenCalled();
    expect(max.value).toBe('16000');
  });

  it('hides the bounds and peak option for a number, but keeps warning levels', () => {
    openMenu();
    expect(screen.queryByLabelText('Min for RPM')).toBeNull();
    expect(screen.queryByText('Mark the highest value so far')).toBeNull();
    expect(screen.getByLabelText('Critical level for RPM')).toBeTruthy();
  });

  it('sets a warning level and the peak mark', () => {
    const { onChange } = openMenu({ RPM: { ...DEFAULT_OVERLAY_SETTING, style: 'bar' } });
    const warn = screen.getByLabelText('Warning level for RPM');
    fireEvent.change(warn, { target: { value: '11000' } });
    fireEvent.blur(warn);
    expect(onChange).toHaveBeenLastCalledWith('RPM', { warn: 11000 });

    fireEvent.click(screen.getByLabelText('Mark the highest value so far'));
    expect(onChange).toHaveBeenLastCalledWith('RPM', { showPeak: true });
  });

  it('opens a channel on the graph from the Channels tab, hiding channels without data', () => {
    const { toggleChannel } = openMenu();
    fireEvent.click(screen.getByRole('tab', { name: 'Channels' }));

    expect(screen.queryByLabelText('Open Empty')).toBeNull();
    expect((screen.getByLabelText('Open RPM') as HTMLInputElement).checked).toBe(true);
    fireEvent.click(screen.getByLabelText('Open LateralAcc'));
    expect(toggleChannel).toHaveBeenCalledWith(2, '#0f0');
  });

  it('adds an item and shows which channel it picked', () => {
    const { overlay } = openMenu({}, [{ id: 'g1', kind: 'gg', channels: {} }]);
    fireEvent.click(screen.getByRole('tab', { name: 'Items' }));

    expect(screen.getByRole('option', { name: 'Auto (LateralAcc)' })).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Add an item'), { target: { value: 'trackMap' } });
    expect(overlay.items.addItem).toHaveBeenCalledWith('trackMap');
  });

  it('saves a layout by name', () => {
    const { overlay } = openMenu();
    fireEvent.click(screen.getByRole('tab', { name: 'Layouts' }));
    fireEvent.change(screen.getByLabelText('Layout name'), { target: { value: 'Race' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(overlay.presets.save).toHaveBeenCalledWith('Race');
  });

  it('picks a video-only color and goes back to the graph color', () => {
    const { onChange } = openMenu({ RPM: { ...DEFAULT_OVERLAY_SETTING, style: 'bar', color: '#00aaff' } });
    const picker = screen.getByLabelText('Video color for RPM') as HTMLInputElement;
    expect(picker.value).toBe('#00aaff');

    fireEvent.change(picker, { target: { value: '#22c55e' } });
    expect(onChange).toHaveBeenLastCalledWith('RPM', { color: '#22c55e' });

    fireEvent.click(screen.getByRole('button', { name: 'Graph color' }));
    expect(onChange).toHaveBeenLastCalledWith('RPM', { color: null });
  });

  it('starts the picker at the graph color and offers no reset until changed', () => {
    openMenu({ RPM: { ...DEFAULT_OVERLAY_SETTING, style: 'ring' } });
    expect((screen.getByLabelText('Video color for RPM') as HTMLInputElement).value).toBe('#ff0000');
    expect(screen.queryByRole('button', { name: 'Graph color' })).toBeNull();
  });

  it('has no color picker for a plain number, which is white text', () => {
    openMenu({ RPM: { ...DEFAULT_OVERLAY_SETTING, color: '#00aaff' } });
    expect(screen.queryByLabelText('Video color for RPM')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Graph color' })).toBeNull();
  });

  it('resets a channel and closes on Escape', () => {
    const { onReset } = openMenu();
    fireEvent.click(screen.getByRole('button', { name: 'Reset' }));
    expect(onReset).toHaveBeenCalledWith('RPM');

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
