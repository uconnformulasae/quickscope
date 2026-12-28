// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import type { Plotly } from './analysis-helpers';
import { fitPlotlyToFrame } from './usePlotlyChart';

describe('fitPlotlyToFrame', () => {
  it('relayouts the plot to the frame size', () => {
    const relayout = vi.fn(() => Promise.resolve());
    const plotly = { relayout } as unknown as Plotly;

    const frame = document.createElement('div');
    Object.defineProperty(frame, 'clientWidth', { value: 640 });
    Object.defineProperty(frame, 'clientHeight', { value: 420 });
    const plot = document.createElement('div') as HTMLElement & { _fullLayout?: { width: number; height: number } };
    plot._fullLayout = { width: 280, height: 280 };

    fitPlotlyToFrame(plotly, frame, plot);

    expect(relayout).toHaveBeenCalledWith(plot, { width: 640, height: 420 });
  });

  it('does nothing before the plot is drawn or when the size already matches', () => {
    const relayout = vi.fn(() => Promise.resolve());
    const plotly = { relayout } as unknown as Plotly;
    const frame = document.createElement('div');
    Object.defineProperty(frame, 'clientWidth', { value: 640 });
    Object.defineProperty(frame, 'clientHeight', { value: 420 });

    const plot = document.createElement('div') as HTMLElement & { _fullLayout?: { width: number; height: number } };
    fitPlotlyToFrame(plotly, frame, plot);
    plot._fullLayout = { width: 640, height: 420 };
    fitPlotlyToFrame(plotly, frame, plot);

    expect(relayout).not.toHaveBeenCalled();
  });
});
