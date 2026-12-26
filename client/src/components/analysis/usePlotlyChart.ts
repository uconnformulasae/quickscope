import { useEffect, useRef, type DependencyList, type RefObject } from 'react';
import { ensurePlotly, type Plotly } from './analysis-helpers';

export interface PlotlyFigure {
  data: object[];
  layout: object;
}

const CONFIG = { responsive: true, displayModeBar: false, displaylogo: false };

type PlotDiv = HTMLElement & { _fullLayout?: { width?: number; height?: number } };

/** Relayout the plot in `plot` to fill `frame`, if its size differs. */
export function fitPlotlyToFrame(plotly: Plotly, frame: HTMLElement, plot: HTMLElement): void {
  const layout = (plot as PlotDiv)._fullLayout;
  if (!layout) return;
  const width = Math.floor(frame.clientWidth);
  const height = Math.floor(frame.clientHeight);
  if (width < 2 || height < 2) return;
  if (layout.width === width && layout.height === height) return;
  void Promise.resolve(plotly.relayout(plot, { width, height })).catch(() => {});
}

/**
 * Draws `figure()` into `chartRef` with Plotly, sized to `frameRef`, again
 * whenever `deps` change, and purges the chart on change and unmount. `figure`
 * runs once Plotly has loaded; pass null when there is nothing to draw, so
 * Plotly isn't loaded.
 */
export function usePlotlyChart(
  frameRef: RefObject<HTMLDivElement>,
  chartRef: RefObject<HTMLDivElement>,
  figure: (() => PlotlyFigure | null) | null,
  deps: DependencyList,
) {
  const plotted = useRef<{ plotly: Plotly; el: HTMLDivElement } | null>(null);

  // Plotly's `responsive` only follows window resizes; dragging a sidebar
  // resizes the frame alone and would leave the plot at its old box.
  useEffect(() => {
    const frame = frameRef.current;
    if (!frame) return;
    let raf = 0;
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        const p = plotted.current;
        if (p) fitPlotlyToFrame(p.plotly, frame, p.el);
      });
    });
    observer.observe(frame);
    return () => {
      cancelAnimationFrame(raf);
      observer.disconnect();
    };
  }, [frameRef]);

  useEffect(() => {
    if (!chartRef.current || !figure) return;
    // Plotly loads lazily; if the tab unmounts (or deps change) before it
    // arrives, don't render into the detached node -- that leaks a chart
    // (and, for scattergl, a WebGL context) that nothing will ever purge.
    let cancelled = false;
    let drawn: { plotly: Plotly; el: HTMLDivElement } | null = null;
    ensurePlotly((plotly) => {
      const el = chartRef.current;
      const fig = !cancelled && el ? figure() : null;
      if (!el || !fig) return;
      const ready = plotly.react(el, fig.data, fig.layout, CONFIG);
      drawn = plotted.current = { plotly, el };
      const fit = () => {
        if (!cancelled && frameRef.current) fitPlotlyToFrame(plotly, frameRef.current, el);
      };
      fit();
      void Promise.resolve(ready).then(fit);
    });
    return () => {
      cancelled = true;
      if (!drawn) return;
      drawn.plotly.purge(drawn.el);
      if (plotted.current === drawn) plotted.current = null;
    };
  }, deps);
}
