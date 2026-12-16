import { useCallback, useEffect, useMemo, useRef } from 'react';
import { fetchGPS } from './api';
import { describeChannel, inferCarType } from './channel-dictionary';
import { buildLapWindows } from './lap-compare';
import type { SourceChannel } from './overlayItems';
import type { OverlaySeries, OverlaySource } from './overlaySource';
import type { DisplaySamplesFn } from './useDisplaySamples';
import type { ActiveChannel, DerivedChannel } from './useXRKStore';
import type { ChannelSample, XRKSession } from './xrk-parser';

interface OverlaySourceArgs {
  session: XRKSession | null;
  sessionKey: string | null;
  activeChannels: ActiveChannel[];
  derivedChannels: DerivedChannel[];
  derivedSamples: Map<number, ChannelSample[]> | undefined;
  display: DisplaySamplesFn;
  channelLabels: Record<string, string>;
  ensureChannelsLoaded: (names: string[]) => Promise<void>;
  toggleChannel: (id: number, color: string) => void;
}

/** The open log as the video overlay sees it: every channel, loadable on demand. */
export function useOverlaySource({
  session, sessionKey, activeChannels, derivedChannels, derivedSamples, display, channelLabels, ensureChannelsLoaded, toggleChannel,
}: OverlaySourceArgs): OverlaySource | null {
  // Channels already asked for, so each is fetched once per log.
  const requested = useRef(new Set<string>());
  useEffect(() => {
    requested.current = new Set();
  }, [sessionKey]);

  const car = useMemo(
    () => (session ? inferCarType(Array.from(session.channels.values(), (c) => c.shortName), session.metadata?.vehicle) : 'unknown'),
    [session],
  );

  const channels = useMemo<SourceChannel[]>(() => {
    if (!session) return [];
    const open = new Set(activeChannels.map((ac) => ac.channelId));
    const fromLog = Array.from(session.channels.values(), (ch): SourceChannel => {
      const info = describeChannel(ch.shortName, car, channelLabels);
      const loaded = session.samples.get(ch.index)?.length ?? 0;
      return {
        id: ch.index, name: ch.shortName, label: info.label, units: ch.units, color: ch.color,
        role: info.role, roleRank: info.roleRank, hasData: (ch.fileSampleCount ?? 0) > 0 || loaded > 0, isOpen: open.has(ch.index),
      };
    });
    const derived = derivedChannels.map((dc): SourceChannel => ({
      id: dc.id, name: dc.name, label: channelLabels[dc.name]?.trim() || dc.name, units: dc.units, color: dc.color,
      hasData: (derivedSamples?.get(dc.id)?.length ?? 0) > 0, isOpen: open.has(dc.id),
    }));
    return [...fromLog, ...derived];
  }, [session, car, channelLabels, activeChannels, derivedChannels, derivedSamples]);

  const seriesFor = useMemo(() => {
    const byName = new Map(channels.map((c) => [c.name, c]));
    const converted = new Map<string, OverlaySeries | null>();
    return (name: string): OverlaySeries | null => {
      if (converted.has(name)) return converted.get(name)!;
      const channel = byName.get(name);
      const raw = channel && (session?.samples.get(channel.id) ?? derivedSamples?.get(channel.id));
      const series = channel && raw && raw.length > 0
        ? { name, label: channel.label, ...display(channel.id, name, channel.units, raw) }
        : null;
      converted.set(name, series);
      return series;
    };
  }, [channels, session, derivedSamples, display]);

  const ensureLoaded = useCallback((names: string[]) => {
    const missing = names.filter((name) => name && !requested.current.has(name) && !seriesFor(name));
    if (missing.length === 0) return;
    for (const name of missing) requested.current.add(name);
    ensureChannelsLoaded(missing).catch((err) => {
      for (const name of missing) requested.current.delete(name);
      console.error('Loading overlay channels failed:', err);
    });
  }, [seriesFor, ensureChannelsLoaded]);

  const laps = useMemo(() => (session ? buildLapWindows(session.lapMarkers) : []), [session]);

  return useMemo(() => (session && sessionKey
    ? { sessionKey, channels, seriesFor, ensureLoaded, toggleChannel, laps, loadGps: fetchGPS }
    : null), [session, sessionKey, channels, seriesFor, ensureLoaded, toggleChannel, laps]);
}
