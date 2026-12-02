/**
 * Shared helpers for analysis panel tabs.
 */
import type { XRKSession, ChannelSample } from '../../lib/xrk-parser';
import type { DerivedChannel } from '../../lib/useXRKStore';
import type { DisplaySamplesFn } from '../../lib/useDisplaySamples';

/** Resolve channel info from session or derived channels. With `display`,
 *  `units` is the display unit (see useDisplaySamples). */
export function resolveChannel(id: number, session: XRKSession, derivedChannels?: DerivedChannel[], display?: DisplaySamplesFn) {
  const chan = rawChannel(id, session, derivedChannels);
  if (!chan || !display) return chan;
  return { ...chan, units: display.unitOf(chan.shortName, chan.units) };
}

function rawChannel(id: number, session: XRKSession, derivedChannels?: DerivedChannel[]) {
  const sessionChan = session.channels.get(id);
  if (sessionChan) return sessionChan;
  const dc = derivedChannels?.find(d => d.id === id);
  if (dc) return { index: dc.id, shortName: dc.name, longName: dc.name, units: dc.units, color: dc.color, sampleRateHz: 0, sampleRateRaw: 0, fileSampleCount: 0 } satisfies import('../../lib/xrk-parser').ChannelDef;
  return null;
}

/** Resolve sample data from session or derived samples map. With `display`
 *  (and the derived channel list, for derived units), values are converted
 *  to display units. */
export function resolveSamples(
  id: number, session: XRKSession, derivedSamplesMap?: Map<number, ChannelSample[]>,
  display?: DisplaySamplesFn, derivedChannels?: DerivedChannel[],
) {
  const raw = session.samples.get(id) || derivedSamplesMap?.get(id) || [];
  if (!display) return raw;
  const chan = rawChannel(id, session, derivedChannels);
  return chan ? display(id, chan.shortName, chan.units, raw).samples : raw;
}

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
  react(el: HTMLElement, data: object[], layout: object, config: object): void;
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
