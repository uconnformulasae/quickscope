/**
 * Shared helpers for analysis panel tabs.
 */

/** Format a number compactly based on magnitude */
export function formatNum(n: number): string {
  if (Math.abs(n) >= 10000) return n.toFixed(0);
  if (Math.abs(n) >= 100) return n.toFixed(1);
  if (Math.abs(n) >= 1) return n.toFixed(2);
  return n.toFixed(3);
}

/** Read Plotly-relevant CSS custom properties from the current theme */
export function getPlotlyColors() {
  const s = getComputedStyle(document.documentElement);
  return {
    gridcolor: s.getPropertyValue('--chart-grid').trim(),
    tickfontColor: s.getPropertyValue('--chart-text').trim(),
    fontColor: s.getPropertyValue('--chart-text').trim(),
    hoverBg: s.getPropertyValue('--chart-cursor-pill').trim(),
    hoverText: s.getPropertyValue('--chart-cursor-pill-text').trim(),
    borderColor: s.getPropertyValue('--chart-separator').trim(),
  };
}

/** The parts of Plotly the analysis tabs call. */
export interface Plotly {
  react(el: HTMLElement, data: object[], layout: object, config: object): Promise<unknown> | void;
  relayout(el: HTMLElement, update: { width: number; height: number }): Promise<unknown>;
  purge(el: HTMLElement): void;
}

let plotly: Plotly | null = null;
let plotlyPromise: Promise<Plotly> | null = null;

/** Calls `onReady` with the bundled Plotly.js, loading it on first use. Works offline. */
export function ensurePlotly(onReady: (plotly: Plotly) => void) {
  if (plotly) {
    onReady(plotly);
    return;
  }
  if (!plotlyPromise) {
    plotlyPromise = import('plotly.js-dist-min').then((mod) => (plotly = mod.default ?? mod) as Plotly);
    plotlyPromise.catch(() => { plotlyPromise = null; }); // allow a retry on the next call
  }
  plotlyPromise.then(onReady).catch((err) => console.error('Failed to load Plotly', err));
}
