// @vitest-environment jsdom
import './test/dom-setup';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import App from './App';
import { PreferencesProvider } from './lib/usePreferences';
import type { SessionInfo } from './lib/api';
import { channelDataResponse, routeFetch } from './test/fetch';

const info: SessionInfo = {
  metadata: { vehicle: '', driver: '', date: '', time: '', venue: '', championship: '', sessionType: '' },
  channels: [{ name: 'RPM', units: 'rpm', sampleCount: 2, sampleRateHz: 1, color: '#f00', index: 1 }],
  durationMs: 1000,
  totalSamples: 2,
  lapCount: 0,
};

vi.mock('./components/SessionBrowser', () => ({
  SessionBrowser: ({ onSessionLoaded }: {
    onSessionLoaded: (info: SessionInfo, id: string, fileName: string, source: 'manual_upload', name: string) => Promise<void>;
  }) => <button onClick={() => void onSessionLoaded(info, 'sid-1', 'run.xrk', 'manual_upload', 'run')}>load session</button>,
}));
vi.mock('./components/SessionHeader', () => ({
  SessionHeader: ({ onExportOpen }: { onExportOpen?: () => void }) => <button onClick={onExportOpen}>open export</button>,
}));
vi.mock('./components/ChannelSidebar', () => ({ ChannelSidebar: () => null }));
vi.mock('./components/TelemetryChart', () => ({ TelemetryChart: () => null }));
vi.mock('./components/AnalysisPanel', () => ({ AnalysisPanel: () => null }));

let fetchMock: ReturnType<typeof routeFetch>;

beforeEach(() => {
  fetchMock = routeFetch({
    '/api/data': () => channelDataResponse({ RPM: { timestamps: [0, 1000], values: [1, 2] } }),
    '/api/laps': () => ({ laps: [], source: 'none' }),
    '/api/sessions/sid-1/export': () => 'csv',
  });
  vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: vi.fn(() => 'blob:x'), revokeObjectURL: vi.fn() }));
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
});

describe('App CSV export', () => {
  it("exports the session this window shows, not the backend's active one", async () => {
    render(<PreferencesProvider><App /></PreferencesProvider>);
    fireEvent.click(screen.getByText('load session'));
    fireEvent.click(await screen.findByText('open export'));
    fireEvent.click(screen.getByText(/Export\s+1\s+channels/));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining('/export?'), expect.anything()));
    const exportUrl = fetchMock.mock.calls.map(([u]) => String(u)).find(u => u.includes('/export?'));
    expect(exportUrl).toContain('/api/sessions/sid-1/export?channels=RPM');
  });
});
