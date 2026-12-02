/** Look up an active channel's definition and samples, whether it is one of
 *  the session's channels or a derived one. */
import type { ChannelDef, ChannelSample, XRKSession } from './xrk-parser';
import type { DerivedChannel } from './useXRKStore';
import type { DisplaySamplesFn } from './useDisplaySamples';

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
  if (dc) return { index: dc.id, shortName: dc.name, longName: dc.name, units: dc.units, color: dc.color, sampleRateHz: 0, sampleRateRaw: 0, fileSampleCount: 0 } satisfies ChannelDef;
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
