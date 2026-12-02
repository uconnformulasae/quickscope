// @vitest-environment jsdom
import '../../test/dom-setup';
import { sessionWithChannels, ramp } from '../../test/fixtures';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from '@testing-library/react';

let plotly: { react: ReturnType<typeof vi.fn>; purge: ReturnType<typeof vi.fn> };
let finishLoading: () => Promise<void>;

// The Plotly bundle stays "downloading" until the test calls finishLoading().
// Plotly is cached once loaded, so each test imports HistogramTab afresh.
beforeEach(() => {
  vi.resetModules();
  plotly = { react: vi.fn(), purge: vi.fn() };
  let release!: () => void;
  const loaded = new Promise<void>((resolve) => { release = resolve; });
  vi.doMock('plotly.js-dist-min', async () => {
    await loaded;
    return { default: plotly };
  });
  finishLoading = async () => {
    release();
    await vi.dynamicImportSettled();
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
});
