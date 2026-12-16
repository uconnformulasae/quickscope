// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ThemeToggle } from './ThemeToggle';
import { SettingsDialog } from './SettingsDialog';
import { SessionHeader } from './SessionHeader';
import { useTheme } from '../lib/useTheme';
import { makeSession } from '../test-fixtures';

let fetchMock: ReturnType<typeof vi.fn>;

function jsonResponse(body: unknown, status = 200) {
  return { ok: status < 400, status, statusText: '', json: async () => body } as Response;
}

beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  localStorage.clear();
});

describe('ThemeToggle', () => {
  it('offers the opposite theme and calls onToggle', () => {
    const onToggle = vi.fn();
    const { rerender } = render(<ThemeToggle theme="dark" onToggle={onToggle} />);
    fireEvent.click(screen.getByTitle('Switch to light mode'));
    expect(onToggle).toHaveBeenCalledTimes(1);

    rerender(<ThemeToggle theme="light" onToggle={onToggle} />);
    expect(screen.getByTitle('Switch to dark mode')).toBeTruthy();
  });
});

describe('useTheme', () => {
  it('defaults to dark and applies the class to <html>', () => {
    const { result } = renderHook(() => useTheme());
    expect(result.current.theme).toBe('dark');
    expect(document.documentElement.classList.contains('dark')).toBe(true);
  });

  it('restores a saved theme and persists toggles', () => {
    localStorage.setItem('quickscope-theme', 'light');
    const { result } = renderHook(() => useTheme());
    expect(result.current.theme).toBe('light');

    act(() => result.current.toggleTheme());
    expect(result.current.theme).toBe('dark');
    expect(localStorage.getItem('quickscope-theme')).toBe('dark');
    expect(document.documentElement.classList.contains('light')).toBe(false);
  });

  it('ignores an invalid saved value', () => {
    localStorage.setItem('quickscope-theme', 'purple');
    const { result } = renderHook(() => useTheme());
    expect(result.current.theme).toBe('dark');
  });
});

describe('SettingsDialog', () => {
  const stored = { aim_wifi_ssid: 'AiM-EVO5', aim_device_ip: '10.0.0.5', aim_device_port: 2001 };

  it('loads settings into the form', async () => {
    fetchMock.mockResolvedValue(jsonResponse(stored));
    render(<SettingsDialog onClose={() => {}} />);
    expect(await screen.findByDisplayValue('10.0.0.5')).toBeTruthy();
    expect(screen.getByDisplayValue('AiM-EVO5')).toBeTruthy();
    expect(screen.getByDisplayValue('2001')).toBeTruthy();
  });

  it('shows a load error', async () => {
    fetchMock.mockResolvedValue(jsonResponse({}, 500));
    render(<SettingsDialog onClose={() => {}} />);
    expect(await screen.findByText('Failed to get settings: 500')).toBeTruthy();
  });

  /** Answers by address, because the dialog also asks for the team-sync status. */
  function answer(put: () => Response) {
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (String(url).endsWith('/api/sync/status')) {
        return jsonResponse({ configured: false, signed_in: false, user: null, state: 'off', last_sync: null, queued_uploads: 0, notices: [] });
      }
      if (init?.method === 'PUT') return put();
      return jsonResponse(stored);
    });
  }

  it('saves edits and defaults an empty port to 2000', async () => {
    answer(() => jsonResponse({}));
    render(<SettingsDialog onClose={() => {}} />);
    const ip = await screen.findByDisplayValue('10.0.0.5');
    fireEvent.change(ip, { target: { value: '192.168.4.1' } });
    fireEvent.change(screen.getByDisplayValue('2001'), { target: { value: '' } });

    fireEvent.click(screen.getByText('Save'));

    expect(await screen.findByText('Settings saved.')).toBeTruthy();
    const [url, init] = fetchMock.mock.calls.find(([, i]) => (i as RequestInit | undefined)?.method === 'PUT')!;
    expect(String(url)).toContain('/api/settings');
    expect(JSON.parse(init.body)).toEqual({ aim_wifi_ssid: 'AiM-EVO5', aim_device_ip: '192.168.4.1', aim_device_port: 2000 });
  });

  it('shows a save error', async () => {
    answer(() => jsonResponse({}, 500));
    render(<SettingsDialog onClose={() => {}} />);
    await screen.findByDisplayValue('10.0.0.5');
    fireEvent.click(screen.getByText('Save'));
    expect(await screen.findByText('Failed to update settings: 500')).toBeTruthy();
  });

  it('closes on Escape, Cancel and backdrop click but not on a click inside', async () => {
    fetchMock.mockResolvedValue(jsonResponse(stored));
    const onClose = vi.fn();
    const { container } = render(<SettingsDialog onClose={onClose} />);
    await screen.findByDisplayValue('10.0.0.5');

    fireEvent.click(screen.getByText('Settings'));
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.keyDown(window, { key: 'Escape' });
    fireEvent.click(screen.getByText('Cancel'));
    fireEvent.click(container.firstChild as Element);
    expect(onClose).toHaveBeenCalledTimes(3);
  });
});

describe('SessionHeader', () => {
  function renderHeader(overrides: Partial<Parameters<typeof SessionHeader>[0]> = {}) {
    const handlers = {
      onToggleLeft: vi.fn(),
      onToggleRight: vi.fn(),
      onFileSelected: vi.fn(),
      onExportOpen: vi.fn(),
      onBack: vi.fn(),
      onToggleTheme: vi.fn(),
      onViewModeChange: vi.fn(),
      onSessionInfoOpen: vi.fn(),
    };
    const utils = render(
      <SessionHeader
        session={makeSession({
          durationMs: 61_234,
          lapMarkers: [{ timestamp: 0, lapNumber: 0 }, { timestamp: 30_000, lapNumber: 1 }, { timestamp: 60_000, lapNumber: 2 }],
        })}
        fileName="run.xrk"
        leftOpen
        rightOpen={false}
        totalSamples={12345}
        theme="dark"
        viewMode="chart"
        {...handlers}
        {...overrides}
      />,
    );
    return { ...utils, handlers };
  }

  it('shows file name, metadata, duration, lap count and sample count', () => {
    renderHeader();
    expect(screen.getByText('run.xrk')).toBeTruthy();
    expect(screen.getByText('CT16-EV')).toBeTruthy();
    expect(screen.getByText('Driver A')).toBeTruthy();
    expect(screen.getByText('01:01.234')).toBeTruthy();
    expect(screen.getByText('2 laps')).toBeTruthy();
    expect(screen.getByText('Lot')).toBeTruthy();
    expect(screen.getByText((12345).toLocaleString())).toBeTruthy();
  });

  it('wires navigation, sidebar and view-mode buttons', () => {
    const { handlers } = renderHeader();
    fireEvent.click(screen.getByTitle('Back to sessions'));
    fireEvent.click(screen.getByTitle('Hide channels'));
    fireEvent.click(screen.getByTitle('Show analysis'));
    fireEvent.click(screen.getByText('Table'));
    fireEvent.click(screen.getByTitle('Switch to light mode'));
    expect(handlers.onBack).toHaveBeenCalled();
    expect(handlers.onToggleLeft).toHaveBeenCalled();
    expect(handlers.onToggleRight).toHaveBeenCalled();
    expect(handlers.onViewModeChange).toHaveBeenCalledWith('table');
    expect(handlers.onToggleTheme).toHaveBeenCalled();
  });

  it('opens the menu for export and session info', () => {
    const { handlers } = renderHeader();
    fireEvent.click(screen.getByTitle('Menu'));
    fireEvent.click(screen.getByText('Export CSV'));
    expect(handlers.onExportOpen).toHaveBeenCalled();
    expect(screen.queryByText('Export CSV')).toBeNull();

    fireEvent.click(screen.getByTitle('Menu'));
    fireEvent.click(screen.getByText('Session Info'));
    expect(handlers.onSessionInfoOpen).toHaveBeenCalled();
  });

  it('closes the menu on an outside click', () => {
    renderHeader();
    fireEvent.click(screen.getByTitle('Menu'));
    expect(screen.getByText('Load File')).toBeTruthy();
    fireEvent.mouseDown(document.body);
    expect(screen.queryByText('Load File')).toBeNull();
  });

  it('passes a picked file to onFileSelected', () => {
    const { handlers } = renderHeader();
    const file = new File(['x'], 'new.xrk');
    fireEvent.change(screen.getByTestId('input-file-hidden'), { target: { files: [file] } });
    expect(handlers.onFileSelected).toHaveBeenCalledWith(file);
  });

  it('passes every picked file, in order', () => {
    const { handlers } = renderHeader();
    const first = new File(['a'], 'a.xrk');
    const second = new File(['b'], 'b.xrz');
    const input = screen.getByTestId('input-file-hidden') as HTMLInputElement;
    expect(input.multiple).toBe(true);
    fireEvent.change(input, { target: { files: [first, second] } });
    expect(handlers.onFileSelected.mock.calls.map((call) => call[0])).toEqual([first, second]);
  });

  it('hides session-only controls without a session', () => {
    renderHeader({ session: null, fileName: null });
    expect(screen.queryByText('Chart')).toBeNull();
    fireEvent.click(screen.getByTitle('Menu'));
    expect(screen.getByText('Load File')).toBeTruthy();
    expect(screen.queryByText('Export CSV')).toBeNull();
  });
});
