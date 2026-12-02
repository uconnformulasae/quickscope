// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SettingsDialog } from './SettingsDialog';
import { PreferencesProvider } from '../lib/usePreferences';
import { json, routeFetch, type Route } from '../test/fetch';

const STORED = { aim_wifi_ssid: 'AiM-Net', aim_device_ip: '10.0.0.1', aim_device_port: 2001 };

let routes: Record<string, Route>;
let saved: unknown[];

beforeEach(() => {
  saved = [];
  routes = {
    '/api/settings': (init) => {
      if (init?.method !== 'PUT') return STORED;
      saved.push(JSON.parse(String(init.body)));
      return saved.at(-1);
    },
  };
  routeFetch(routes);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function renderDialog(onClose = () => {}) {
  return render(
    <PreferencesProvider>
      <SettingsDialog onClose={onClose} />
    </PreferencesProvider>,
  );
}

/** The device IP field, once the stored settings have loaded. */
const ipField = () => screen.findByDisplayValue('10.0.0.1');

const save = () => fireEvent.click(screen.getByRole('button', { name: /save/i }));

describe('SettingsDialog', () => {
  it('loads settings into the form', async () => {
    renderDialog();
    await ipField();
    expect(screen.getByDisplayValue('AiM-Net')).toBeTruthy();
    expect(screen.getByDisplayValue('2001')).toBeTruthy();
  });

  it('shows a load error', async () => {
    routes['/api/settings'] = () => json({}, 500);
    renderDialog();
    expect(await screen.findByText('Failed to get settings: 500')).toBeTruthy();
  });

  it('saves edits and defaults an empty port to 2000', async () => {
    renderDialog();
    fireEvent.change(await ipField(), { target: { value: '192.168.4.1' } });
    fireEvent.change(screen.getByDisplayValue('2001'), { target: { value: '' } });
    save();

    expect(await screen.findByText('Settings saved.')).toBeTruthy();
    expect(saved).toEqual([{ aim_wifi_ssid: 'AiM-Net', aim_device_ip: '192.168.4.1', aim_device_port: 2000 }]);
  });

  it('shows a save error', async () => {
    renderDialog();
    await ipField();
    routes['/api/settings'] = () => json({}, 500);
    save();
    expect(await screen.findByText('Failed to update settings: 500')).toBeTruthy();
  });

  it('shows the backend rejection message', async () => {
    renderDialog();
    await ipField();
    routes['/api/settings'] = () => json({ detail: 'Device IP must be an IP address like 10.0.0.1' }, 400);
    save();
    expect(await screen.findByText('Device IP must be an IP address like 10.0.0.1')).toBeTruthy();
  });

  it('closes on Escape, Cancel and backdrop click but not on a click inside', async () => {
    const onClose = vi.fn();
    const { container } = renderDialog(onClose);
    await ipField();

    fireEvent.click(screen.getByText('Settings'));
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.keyDown(window, { key: 'Escape' });
    fireEvent.click(screen.getByText('Cancel'));
    fireEvent.click(container.firstChild as Element);
    expect(onClose).toHaveBeenCalledTimes(3);
  });
});

describe('SettingsDialog input validation', () => {
  it('blocks saving an invalid device IP and explains why', async () => {
    renderDialog();
    fireEvent.change(await ipField(), { target: { value: 'evil.example.com' } });
    save();

    expect(await screen.findByText(/must be an IP address/)).toBeTruthy();
    expect(saved).toEqual([]);
  });

  it('blocks an out-of-range port', async () => {
    renderDialog();
    await ipField();
    fireEvent.change(screen.getByDisplayValue('2001'), { target: { value: '70000' } });
    save();

    expect(await screen.findByText(/between 1 and 65535/)).toBeTruthy();
    expect(saved).toEqual([]);
  });

  it('sends trimmed, cleaned values when everything is valid', async () => {
    renderDialog();
    fireEvent.change(await ipField(), { target: { value: ' 192.168.4.1 ' } });
    fireEvent.change(screen.getByDisplayValue('AiM-Net'), { target: { value: ' Car​Net ' } });
    save();

    await waitFor(() => expect(saved).toHaveLength(1));
    expect(saved[0]).toEqual({ aim_wifi_ssid: 'CarNet', aim_device_ip: '192.168.4.1', aim_device_port: 2001 });
    expect(await screen.findByText('Settings saved.')).toBeTruthy();
  });
});
