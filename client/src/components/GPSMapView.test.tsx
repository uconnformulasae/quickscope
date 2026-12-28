// @vitest-environment jsdom
import '../test/dom-setup';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { makeChannel, makeSamples, makeSession } from '../test/fixtures';
import { binaryArrays, channelDataResponse, json, routeFetch } from '../test/fetch';
import { createCursorStore } from '../lib/cursorStore';
import { PreferencesProvider } from '../lib/usePreferences';
import { AnalysisPanel } from './AnalysisPanel';
import { GPSMapView } from './GPSMapView';

const baseProps = {
  activeChannels: [],
  viewRange: null,
  analysisTab: 'gps' as const,
  onTabChange: () => {},
  histogramChannelId: null,
  onHistogramChannelChange: () => {},
  xyXChannelId: null,
  xyYChannelId: null,
  onXYChannelChange: () => {},
  onNavigateToTime: () => {},
  derivedChannels: [],
  derivedSamplesMap: new Map(),
  cursorStore: createCursorStore(),
  theme: 'dark' as const,
  selectedLaps: [],
  onToggleLap: () => {},
  onSetSelectedLaps: () => {},
};

const track = {
  lat: [41.8, 41.8005, 41.801, 41.8015, 41.802],
  lon: [-72.2, -72.2005, -72.201, -72.2015, -72.202],
  speed: [10, 20, 30, 20, 10],
  timestamps: [0, 1000, 2000, 3000, 4000],
  speedUnits: 'km/h',
};

let gps: typeof track | null;
let data: () => unknown;
const gpsResponse = () => (gps
  ? binaryArrays(
    { gps: { hasSpeed: true, speedUnits: gps.speedUnits } },
    [gps.timestamps, gps.lat, gps.lon, gps.speed],
  )
  : binaryArrays({ gps: null }, []));
let fetchMock: ReturnType<typeof routeFetch>;
const fetchesOf = (path: string) => fetchMock.mock.calls.map(([url]) => new URL(url)).filter(u => u.pathname === path);
const gpsFetches = () => fetchesOf('/api/gps').length;

beforeEach(() => {
  // No GPS channels by default, so the panel never needs Leaflet in jsdom.
  gps = null;
  data = () => channelDataResponse({});
  fetchMock = routeFetch({ '/api/gps': () => gpsResponse(), '/api/data': () => data() });
});

describe('GPS tab across session changes', () => {
  it('refetches the track when a different session is loaded while the tab stays open', async () => {
    const { rerender } = render(<AnalysisPanel {...baseProps} session={makeSession()} />);
    await screen.findByText('No GPS Data');
    expect(gpsFetches()).toBe(1);

    rerender(<AnalysisPanel {...baseProps} session={makeSession()} />);

    await waitFor(() => expect(gpsFetches()).toBe(2));
  });

  it('does not refetch when the same session only gains channel data', async () => {
    const first = makeSession();
    const { rerender } = render(<AnalysisPanel {...baseProps} session={first} />);
    await screen.findByText('No GPS Data');

    // Same shape as useXRKStore.setChannelSamples: new session object, same metadata.
    rerender(<AnalysisPanel {...baseProps} session={{ ...first, samples: new Map(first.samples) }} />);
    await screen.findByText('No GPS Data');

    expect(gpsFetches()).toBe(1);
  });
});

describe('GPS cursor marker', () => {
  /** Leaflet pane (the stacking layer) that holds the path drawn with this fill colour. */
  function paneOfFill(fill: string): HTMLElement | null {
    const path = document.querySelector(`path[fill="${fill}"]`);
    return path?.closest<HTMLElement>('.leaflet-pane:not(.leaflet-map-pane)') ?? null;
  }

  it('draws the cursor above the speed trail, even after the trail is redrawn', async () => {
    gps = track;
    const sessionKey = {};
    const session = makeSession();
    const { rerender } = render(<GPSMapView sessionKey={sessionKey} session={session} cursorTime={2} selectedLaps={[]} />);
    await waitFor(() => expect(document.querySelector('path[fill="#ffffff"]')).not.toBeNull());

    // A new lap selection rebuilds every trail polyline after the cursor exists.
    rerender(<GPSMapView sessionKey={sessionKey} session={session} cursorTime={3} selectedLaps={[0]} />);

    const cursorPane = paneOfFill('#ffffff');
    const trailPane = document.querySelector<HTMLElement>('.leaflet-overlay-pane');
    expect(cursorPane).not.toBeNull();
    expect(cursorPane).not.toBe(trailPane);
    // overlayPane (the trail) sits at z-index 400 in Leaflet's stylesheet.
    expect(Number(cursorPane!.style.zIndex)).toBeGreaterThan(400);
  });
});

describe('GPS trail colour channel', () => {
  beforeEach(() => {
    localStorage.clear();
    gps = track;
  });

  function renderMap() {
    const session = makeSession({
      channels: new Map([
        [1, makeChannel(1, 'Brake', { units: 'bar' })],
        [2, makeChannel(2, 'RPM', { units: 'rpm' })],
      ]),
      samples: new Map([[2, makeSamples([1000, 3000, 5000, 7000, 9000])]]),
    });
    return render(
      <PreferencesProvider>
        <GPSMapView sessionKey={session.metadata} session={session} />
      </PreferencesProvider>,
    );
  }

  it('colours by GPS speed until another channel is picked', async () => {
    renderMap();

    const select = await screen.findByLabelText<HTMLSelectElement>('Colour trail by');

    expect(select.value).toBe('');
    expect(screen.getByTestId('gps-speed-legend').textContent).toContain('10 – 30 km/h');
  });

  it('uses an already loaded channel without fetching it', async () => {
    renderMap();

    fireEvent.change(await screen.findByLabelText('Colour trail by'), { target: { value: 'RPM' } });

    await waitFor(() => expect(screen.getByTestId('gps-speed-legend').textContent).toContain('1000 – 9000 rpm'));
    expect(fetchesOf('/api/data')).toHaveLength(0);
  });

  it('fetches a channel that has not been loaded yet', async () => {
    data = () => channelDataResponse({ Brake: { timestamps: [0, 1000, 2000, 3000, 4000], values: [0, 40, 80, 20, 0] } });
    renderMap();

    fireEvent.change(await screen.findByLabelText('Colour trail by'), { target: { value: 'Brake' } });

    await waitFor(() => expect(screen.getByTestId('gps-speed-legend').textContent).toContain('0 – 80 bar'));
    expect(fetchesOf('/api/data').map(u => u.searchParams.get('channels'))).toEqual(['Brake']);
  });

  it('reports a channel that fails to load', async () => {
    data = () => json({ detail: 'boom' }, 500);
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    renderMap();

    fireEvent.change(await screen.findByLabelText('Colour trail by'), { target: { value: 'Brake' } });

    await screen.findByText("Couldn't load Brake");
    expect(consoleError).toHaveBeenCalled();
  });

  it('colours by a derived channel from its evaluated samples', async () => {
    localStorage.setItem('quickscope-preferences', JSON.stringify({ gpsColorChannel: 'Brake Bias' }));
    const session = makeSession({ channels: new Map([[1, makeChannel(1, 'RPM', { units: 'rpm' })]]) });
    render(
      <PreferencesProvider>
        <GPSMapView
          sessionKey={session.metadata}
          session={session}
          derivedChannels={[{ id: 10001, name: 'Brake Bias', units: '%', mode: 'formula', expression: '1', color: '#fff' }]}
          derivedSamplesMap={new Map([[10001, makeSamples([20, 40, 60, 80, 100])]])}
        />
      </PreferencesProvider>,
    );

    await waitFor(() => expect(screen.getByTestId('gps-speed-legend').textContent).toContain('20 – 100 %'));
    expect(fetchesOf('/api/data')).toHaveLength(0);
  });

  it('falls back to speed when the saved channel is not in this session', async () => {
    localStorage.setItem('quickscope-preferences', JSON.stringify({ gpsColorChannel: 'Steering' }));
    renderMap();

    const select = await screen.findByLabelText<HTMLSelectElement>('Colour trail by');

    expect(select.value).toBe('');
    expect(screen.getByTestId('gps-speed-legend').textContent).toContain('km/h');
  });
});
