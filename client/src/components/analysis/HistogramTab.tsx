import { useRef } from 'react';
import type { XRKSession, ChannelSample } from '../../lib/xrk-parser';
import type { ActiveChannel, DerivedChannel } from '../../lib/useXRKStore';
import { getPlotlyColors } from './analysis-helpers';
import { resolveChannel, resolveSamples } from '../../lib/resolve-channel';
import { usePlotlyChart } from './usePlotlyChart';
import { useDisplaySamples } from '../../lib/useDisplaySamples';
import type { Theme } from '../../lib/useTheme';

export function HistogramTab({ session, activeChannels, channelId, onChannelChange, derivedChannels, derivedSamplesMap, theme }: {
  session: XRKSession;
  activeChannels: ActiveChannel[];
  channelId: number | null;
  onChannelChange: (id: number | null) => void;
  derivedChannels?: DerivedChannel[];
  derivedSamplesMap?: Map<number, ChannelSample[]>;
  theme?: Theme;
}) {
  const display = useDisplaySamples();
  const frameRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<HTMLDivElement>(null);

  const activeChannelIdsWithData = activeChannels
    .filter(ac => resolveSamples(ac.channelId, session, derivedSamplesMap, display, derivedChannels).length > 0)
    .map(ac => ac.channelId);
  const hasValidSelectedChannel = channelId != null && activeChannelIdsWithData.includes(channelId);
  const effectiveChannelId = hasValidSelectedChannel ? channelId : activeChannelIdsWithData[0] ?? null;
  const chan = effectiveChannelId != null ? resolveChannel(effectiveChannelId, session, derivedChannels, display) : null;
  const activeChan = activeChannels.find(ac => ac.channelId === effectiveChannelId);

  const sampleCount = chan ? resolveSamples(chan.index, session, derivedSamplesMap, display, derivedChannels).length : 0;
  const hasData = sampleCount > 0;

  usePlotlyChart(frameRef, chartRef, chan && activeChan && hasData ? () => {
    const pc = getPlotlyColors();
    const values = resolveSamples(chan.index, session, derivedSamplesMap, display, derivedChannels).map(s => s.value);
    return {
      data: [{
        type: 'histogram',
        x: values,
        nbinsx: 50,
        marker: { color: activeChan.color, opacity: 0.8, line: { width: 0 } },
        name: chan.shortName,
      }],
      layout: {
        paper_bgcolor: 'transparent',
        plot_bgcolor: 'transparent',
        xaxis: {
          title: `${chan.shortName}${chan.units ? ` (${chan.units})` : ''}`,
          tickfont: { size: 10, color: pc.tickfontColor, family: 'JetBrains Mono' },
          gridcolor: pc.gridcolor,
        },
        yaxis: {
          title: 'Count',
          tickfont: { size: 10, color: pc.tickfontColor, family: 'JetBrains Mono' },
          gridcolor: pc.gridcolor,
        },
        margin: { l: 45, r: 15, t: 15, b: 45 },
        autosize: true,
        bargap: 0.05,
        font: { family: 'DM Sans', color: pc.fontColor, size: 11 },
        hoverlabel: {
          bgcolor: pc.hoverBg,
          font: { color: pc.hoverText, family: 'JetBrains Mono', size: 11 },
          bordercolor: pc.borderColor,
        },
      },
    };
  } : null,
  // chan is rebuilt each render when units convert; key on its identity fields.
  [session, chan?.index, chan?.units, activeChan, derivedChannels, derivedSamplesMap, theme, display]);

  return (
    <div className="p-2 flex flex-col gap-2 h-full min-h-0">
      <select
        value={effectiveChannelId ?? ''}
        onChange={e => onChannelChange(e.target.value ? Number(e.target.value) : null)}
        className="w-full bg-muted border border-border rounded-md px-2 py-1.5 text-xs text-foreground focus:outline-none focus:ring-1 focus:ring-ring"
      >
        <option value="">Select channel...</option>
        {activeChannels.map(ac => {
          const c = resolveChannel(ac.channelId, session, derivedChannels, display);
          const count = resolveSamples(ac.channelId, session, derivedSamplesMap, display, derivedChannels).length;
          if (!c) return null;
          return (
            <option key={ac.channelId} value={ac.channelId} disabled={count === 0}>
              {c.shortName}{c.units ? ` (${c.units})` : ''}{count === 0 ? ' — no data' : ''}
            </option>
          );
        })}
      </select>

      {chan && !hasData ? (
        <div className="flex-1 flex items-center justify-center text-muted-foreground text-xs italic">
          No data recorded for {chan.shortName} in this session
        </div>
      ) : (
        <div ref={frameRef} data-plot-frame className="relative flex-1 min-h-0 min-w-0">
          <div ref={chartRef} className="absolute inset-0" />
        </div>
      )}

      {!chan && (
        <div className="flex items-center justify-center h-32 text-muted-foreground text-xs">
          Select an active channel to view distribution
        </div>
      )}
    </div>
  );
}
