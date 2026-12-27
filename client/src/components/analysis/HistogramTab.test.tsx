// @vitest-environment jsdom
import '../../test/dom-setup';
import { sessionWithChannels, makeSamples, ramp } from '../../test/fixtures';
import type { ChannelSample } from '../../lib/xrk-parser';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render } from '@testing-library/react';

type Fake = { react: ReturnType<typeof vi.fn>; purge: ReturnType<typeof vi.fn>; relayout: ReturnType<typeof vi.fn> };
let plotly: Fake;
let finishLoading: () => Promise<void>;

// jsdom never fetches the script tag, so the Plotly bundle stays "downloading"
// until the test calls finishLoading(). Plotly is cached once loaded, so each
// test imports HistogramTab afresh.
beforeEach(() => {
  vi.resetModules();
  plotly = { react: vi.fn(), purge: vi.fn(), relayout: vi.fn(() => Promise.resolve()) };
  const win = window as Window & { Plotly?: Fake };
  delete win.Plotly;
  document.querySelectorAll('script[src*="plotly"]').forEach(s => s.remove());
  finishLoading = async () => {
    win.Plotly = plotly;
    document.querySelector('script[src*="plotly"]')?.dispatchEvent(new Event('load'));
    await act(async () => {});
  };
});

describe('HistogramTab', () => {
  const session = sessionWithChannels({
    1: { name: 'RPM', samples: ramp(100) },
    2: { name: 'Speed', samples: ramp(100) },
  });
  const active = [{ channelId: 1, color: '#f00' }, { channelId: 2, color: '#0f0' }];

  it('renders only the current channel when the selection changed while Plotly was loading', async () => {
    const { HistogramTab } = await import('./HistogramTab');
    const { rerender, unmount } = render(
      <HistogramTab session={session} activeChannels={active} channelId={1} onChannelChange={() => {}} />,
    );
    rerender(<HistogramTab session={session} activeChannels={active} channelId={2} onChannelChange={() => {}} />);

    await finishLoading();
    expect(plotly.react).toHaveBeenCalledTimes(1);
    expect(plotly.react.mock.lastCall?.[1][0].name).toBe('Speed');
    unmount();
    expect(plotly.purge).toHaveBeenCalledTimes(1);
  });

  it('does not render after unmounting before Plotly loads', async () => {
    const { HistogramTab } = await import('./HistogramTab');
    const { unmount } = render(
      <HistogramTab session={session} activeChannels={active} channelId={1} onChannelChange={() => {}} />,
    );
    unmount();
    await finishLoading();
    expect(plotly.react).not.toHaveBeenCalled();
  });
  it('redraws when a derived channel is recomputed', async () => {
    const derivedChannels = [{ id: 10000, name: 'Power', units: 'kW', mode: 'formula' as const, expression: 'a*b', color: '#00f' }];
    const derivedActive = [{ channelId: 10000, color: '#00f' }];
    const { HistogramTab } = await import('./HistogramTab');
    const draw = (samples: ChannelSample[]) => (
      <HistogramTab
        session={session}
        activeChannels={derivedActive}
        channelId={10000}
        onChannelChange={() => {}}
        derivedChannels={derivedChannels}
        derivedSamplesMap={new Map([[10000, samples]])}
      />
    );
    const { rerender } = render(draw(makeSamples([1, 2, 3])));
    await finishLoading();
    rerender(draw(makeSamples([4, 5, 6])));

    expect(plotly.react).toHaveBeenCalledTimes(2);
    expect(plotly.react.mock.lastCall?.[1][0].x).toEqual([4, 5, 6]);
  });

  it('scales the histogram to its frame when the frame is resized', async () => {
    let notify: ResizeObserverCallback = () => {};
    vi.stubGlobal('ResizeObserver', class {
      constructor(cb: ResizeObserverCallback) { notify = cb; }
      observe() {}
      disconnect() {}
    });
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { cb(0); return 1; });
    plotly.react.mockImplementation((el: HTMLElement & { _fullLayout?: object }) => {
      el._fullLayout = { width: 100, height: 100 };
    });
    const { HistogramTab } = await import('./HistogramTab');
    render(<HistogramTab session={session} activeChannels={active} channelId={1} onChannelChange={() => {}} />);
    await finishLoading();

    const frame = document.querySelector('[data-plot-frame]') as HTMLElement;
    Object.defineProperty(frame, 'clientWidth', { value: 800 });
    Object.defineProperty(frame, 'clientHeight', { value: 500 });
    act(() => { notify([], {} as ResizeObserver); });

    expect(plotly.relayout).toHaveBeenLastCalledWith(expect.any(HTMLElement), { width: 800, height: 500 });
  });
});
