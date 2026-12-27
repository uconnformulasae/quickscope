/**
 * Shared helpers for analysis panel tabs.
 */
import plotlyUrl from 'plotly.js-dist-min/plotly.min.js?url';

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

/** Fetches the prebuilt Plotly bundle with a script tag. Importing the package
 *  instead would send 4.5 MB of already-minified UMD through Rollup, which
 *  costs 20 s of every `vite build` and emits the same bytes. */
function loadPlotly(): Promise<Plotly> {
  const win = window as Window & { Plotly?: Plotly };
  if (win.Plotly) return Promise.resolve(win.Plotly);
  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = plotlyUrl;
    script.onload = () => {
      if (win.Plotly) resolve(win.Plotly);
      else reject(new Error('Plotly loaded without defining window.Plotly'));
    };
    script.onerror = () => reject(new Error(`Plotly failed to load from ${plotlyUrl}`));
    document.head.append(script);
  });
}

/** Calls `onReady` with the bundled Plotly.js, loading it on first use. Works offline. */
export function ensurePlotly(onReady: (plotly: Plotly) => void) {
  if (plotly) {
    onReady(plotly);
    return;
  }
  if (!plotlyPromise) {
    plotlyPromise = loadPlotly().then((p) => (plotly = p));
    plotlyPromise.catch(() => { plotlyPromise = null; }); // allow a retry on the next call
  }
  plotlyPromise.then(onReady).catch((err) => console.error('Failed to load Plotly', err));
}

/** Starts the Plotly download on the next idle moment. Evaluating the bundle
 *  blocks for most of a second, so the Histogram and XY Plot tabs open at once
 *  only if that happens while the user is still picking a session. */
export function warmPlotly() {
  if (plotly || plotlyPromise) return;
  const whenIdle = window.requestIdleCallback ?? ((cb: () => void) => window.setTimeout(cb, 200));
  whenIdle(() => ensurePlotly(() => {}));
}
