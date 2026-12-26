/** Choosing and sampling the channel that colours the GPS trail. */
import type { ChannelSample, XRKSession } from './xrk-parser';
import type { DerivedChannel } from './useXRKStore';
import { nearestSampleIndex } from './binary-search';

export interface ColorChannelOption {
  id: number;
  name: string;
  units: string;
}

/**
 * Channels that can colour the trail: session channels the logger recorded
 * data for (loaded or not), then derived channels that evaluated to samples.
 * Sorted by name so the list is easy to scan.
 */
export function colorChannelOptions(
  session: XRKSession,
  derivedChannels: DerivedChannel[],
  derivedSamplesMap: Map<number, ChannelSample[]>,
): ColorChannelOption[] {
  const out: ColorChannelOption[] = [];
  for (const c of session.channels.values()) {
    if (c.fileSampleCount > 0) out.push({ id: c.index, name: c.shortName, units: c.units });
  }
  const sessionNames = new Set(out.map(o => o.name));
  for (const d of derivedChannels) {
    if (sessionNames.has(d.name) || !derivedSamplesMap.get(d.id)?.length) continue;
    out.push({ id: d.id, name: d.name, units: d.units });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** Past this, a track point counts as having no sample of the channel. */
const MAX_GAP_MS = 2000;

/**
 * The channel value nearest in time to each of `times` (ms). Points further
 * than `MAX_GAP_MS` from any sample are NaN, so a channel that only logged part
 * of the session doesn't smear its edge values over the rest of the track.
 */
export function valuesAtTimes(samples: ChannelSample[], times: number[]): number[] {
  return times.map(t => {
    const i = nearestSampleIndex(samples, t);
    if (i < 0) return NaN;
    const s = samples[i];
    return Math.abs(s.timestamp - t) <= MAX_GAP_MS ? s.value : NaN;
  });
}

/** Legend label with enough decimals to tell the ends of a narrow range apart. */
export function formatLegendValue(v: number, lo: number, hi: number): string {
  const span = Math.abs(hi - lo);
  const digits = span >= 10 ? 0 : span >= 1 ? 1 : 2;
  return v.toFixed(digits);
}
