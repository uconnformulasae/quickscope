// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { fitPlotlyToFrame } from './plotly-frame';

describe('fitPlotlyToFrame', () => {
  it('relayouts the plot to the frame size', () => {
    const relayout = vi.fn(() => Promise.resolve());
    (window as unknown as { Plotly?: unknown }).Plotly = { relayout };

    const frame = document.createElement('div');
    Object.defineProperty(frame, 'clientWidth', { value: 640 });
    Object.defineProperty(frame, 'clientHeight', { value: 420 });
    const plot = document.createElement('div') as HTMLElement & { _fullLayout?: { width: number; height: number } };
    plot._fullLayout = { width: 280, height: 280 };

    fitPlotlyToFrame(frame, plot);

    expect(relayout).toHaveBeenCalledWith(plot, { width: 640, height: 420 });
    (window as unknown as { Plotly?: unknown }).Plotly = undefined;
  });

  it('does nothing before the plot exists or when the size already matches', () => {
    const relayout = vi.fn(() => Promise.resolve());
    (window as unknown as { Plotly?: unknown }).Plotly = { relayout };
    const frame = document.createElement('div');
    Object.defineProperty(frame, 'clientWidth', { value: 640 });
    Object.defineProperty(frame, 'clientHeight', { value: 420 });

    fitPlotlyToFrame(frame, null);
    const plot = document.createElement('div') as HTMLElement & { _fullLayout?: { width: number; height: number } };
    fitPlotlyToFrame(frame, plot);
    plot._fullLayout = { width: 640, height: 420 };
    fitPlotlyToFrame(frame, plot);

    expect(relayout).not.toHaveBeenCalled();
    (window as unknown as { Plotly?: unknown }).Plotly = undefined;
  });
});
