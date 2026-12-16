import { useEffect, useMemo, useState } from 'react';
import { itemWidgetKey } from '../../lib/overlayLayout';
import { itemKindDef, resolveItemChannels, type OverlayItem } from '../../lib/overlayItems';
import { trackShape, type TrackShape } from '../../lib/overlayMath';
import type { OverlaySeries, OverlaySource } from '../../lib/overlaySource';
import type { CanvasItem } from '../VideoTelemetryOverlay';
import { itemPainter } from './itemPainters';
import { notePainter } from './paintKit';

const NO_CANVASES: CanvasItem[] = [];

/** Track from GPS for the open log, fetched only while a track map is on the video. */
function useTrack(source: OverlaySource | null, isWanted: boolean): TrackShape | null | 'loading' {
  const [track, setTrack] = useState<{ key: string; shape: TrackShape | null } | null>(null);
  const sessionKey = source?.sessionKey ?? null;
  const loadGps = source?.loadGps;

  useEffect(() => {
    if (!isWanted || !sessionKey || !loadGps || track?.key === sessionKey) return;
    let cancelled = false;
    loadGps()
      .then((gps) => {
        if (!cancelled) setTrack({ key: sessionKey, shape: gps ? trackShape(gps) : null });
      })
      .catch((err) => {
        console.error('Loading GPS for the track map failed:', err);
        if (!cancelled) setTrack({ key: sessionKey, shape: null });
      });
    return () => { cancelled = true; };
  }, [isWanted, sessionKey, loadGps, track?.key]);

  return track && track.key === sessionKey ? track.shape : 'loading';
}

/** Turns added items into drawable canvases, loading the channels they use. */
export function useOverlayItemCanvases(items: OverlayItem[], source: OverlaySource | null): CanvasItem[] {
  const resolved = useMemo(
    () => (source ? items.map((item) => ({ item, names: resolveItemChannels(item, source.channels) })) : []),
    [items, source],
  );

  const wantedNames = useMemo(
    () => [...new Set(resolved.flatMap(({ names }) => Object.values(names)).filter(Boolean))],
    [resolved],
  );
  useEffect(() => {
    source?.ensureLoaded(wantedNames);
  }, [source, wantedNames]);

  const track = useTrack(source, items.some((item) => item.kind === 'trackMap'));

  return useMemo(() => {
    if (!source || resolved.length === 0) return NO_CANVASES;
    return resolved.map(({ item, names }): CanvasItem => {
      const def = itemKindDef(item.kind);
      const series: Record<string, OverlaySeries | null> = {};
      let isLoading = false;
      for (const [slot, name] of Object.entries(names)) {
        series[slot] = name ? source.seriesFor(name) : null;
        if (name && !series[slot]) isLoading = true;
      }
      const paint = isLoading
        ? notePainter(def.label, 'Loading channels…')
        : itemPainter(item.kind, { series, laps: source.laps, track });
      return { key: itemWidgetKey(item.id), label: def.label, aspect: def.aspect, size: def.size, paint };
    });
  }, [source, resolved, track]);
}
