import { useEffect, type DependencyList, type RefObject } from 'react';
import { ensurePlotly, type Plotly } from './analysis-helpers';

export interface PlotlyFigure {
  data: object[];
  layout: object;
}

const CONFIG = { responsive: true, displayModeBar: false, displaylogo: false };

/**
 * Draws `figure()` into `ref` with Plotly, again whenever `deps` change, and
 * purges the chart on change and unmount. `figure` runs once Plotly has
 * loaded; pass null when there is nothing to draw, so Plotly isn't loaded.
 */
export function usePlotlyChart(
  ref: RefObject<HTMLDivElement>,
  figure: (() => PlotlyFigure | null) | null,
  deps: DependencyList,
) {
  useEffect(() => {
    if (!ref.current || !figure) return;
    // Plotly loads lazily; if the tab unmounts (or deps change) before it
    // arrives, don't render into the detached node -- that leaks a chart
    // (and, for scattergl, a WebGL context) that nothing will ever purge.
    let cancelled = false;
    let plotted: { plotly: Plotly; el: HTMLDivElement } | null = null;
    ensurePlotly((plotly) => {
      const el = ref.current;
      const fig = !cancelled && el ? figure() : null;
      if (!el || !fig) return;
      plotly.react(el, fig.data, fig.layout, CONFIG);
      plotted = { plotly, el };
    });
    return () => {
      cancelled = true;
      plotted?.plotly.purge(plotted.el);
    };
  }, deps);
}
