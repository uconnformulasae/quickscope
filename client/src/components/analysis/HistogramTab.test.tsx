// @vitest-environment jsdom
import { makeSession, ramp } from '../../test/dom-setup';
import { describe, expect, it, vi } from 'vitest';
import { act, render } from '@testing-library/react';

const pending = vi.hoisted(() => ({ callbacks: [] as (() => void)[] }));
vi.mock('./analysis-helpers', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  // Plotly "still loading": hold the callback until the test releases it.
  ensurePlotly: (onReady: () => void) => { pending.callbacks.push(onReady); },
}));

import { HistogramTab } from './HistogramTab';

describe('HistogramTab', () => {
  const session = makeSession({
    1: { name: 'RPM', samples: ramp(100) },
    2: { name: 'Speed', samples: ramp(100) },
  });
  const active = [{ channelId: 1, color: '#f00' }, { channelId: 2, color: '#0f0' }];
  const setPlotly = (p: unknown) => { (window as unknown as { Plotly?: unknown }).Plotly = p; };

  it('renders only the current channel when the selection changed while Plotly was loading', () => {
    const plotly = { react: vi.fn(), purge: vi.fn() };
    const { rerender, unmount } = render(
      <HistogramTab session={session} activeChannels={active} channelId={1} onChannelChange={() => {}} />,
    );
    rerender(<HistogramTab session={session} activeChannels={active} channelId={2} onChannelChange={() => {}} />);

    setPlotly(plotly);
    pending.callbacks.splice(0).forEach(cb => cb()); // both queued renders resolve
    expect(plotly.react).toHaveBeenCalledTimes(1);
    expect(plotly.react.mock.lastCall?.[1][0].name).toBe('Speed');
    unmount();
    expect(plotly.purge).toHaveBeenCalledTimes(1);
    setPlotly(undefined);
  });

  it('scales the histogram to the frame when the sidebar is resized', async () => {
    let notify: ResizeObserverCallback = () => {};
    const Original = globalThis.ResizeObserver;
    const originalRaf = globalThis.requestAnimationFrame;
    globalThis.ResizeObserver = class {
      constructor(cb: ResizeObserverCallback) { notify = cb; }
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    }) as typeof requestAnimationFrame;

    const relayout = vi.fn(() => Promise.resolve());
    const plotly = {
      react: vi.fn((el: HTMLElement & { _fullLayout?: { width: number; height: number } }) => {
        el._fullLayout = { width: 100, height: 100 };
      }),
      purge: vi.fn(),
      relayout,
    };
    const { unmount } = render(
      <HistogramTab session={session} activeChannels={active} channelId={1} onChannelChange={() => {}} />,
    );
    setPlotly(plotly);
    pending.callbacks.splice(0).forEach(cb => cb());

    const frame = document.querySelector('[data-plot-frame]') as HTMLElement;
    Object.defineProperty(frame, 'clientWidth', { value: 800 });
    Object.defineProperty(frame, 'clientHeight', { value: 500 });
    act(() => { notify([], {} as ResizeObserver); });

    expect(relayout).toHaveBeenCalledWith(expect.any(HTMLElement), { width: 800, height: 500 });
    unmount();
    globalThis.ResizeObserver = Original;
    globalThis.requestAnimationFrame = originalRaf;
    setPlotly(undefined);
  });

  it('does not render after unmounting before Plotly loads', () => {
    const plotly = { react: vi.fn(), purge: vi.fn() };
    const { unmount } = render(
      <HistogramTab session={session} activeChannels={active} channelId={1} onChannelChange={() => {}} />,
    );
    unmount();
    setPlotly(plotly);
    pending.callbacks.splice(0).forEach(cb => cb());
    expect(plotly.react).not.toHaveBeenCalled();
    setPlotly(undefined);
  });
});
