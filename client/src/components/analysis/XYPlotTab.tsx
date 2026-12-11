import { useEffect, useRef } from 'react';
import type { XRKSession, ChannelSample } from '../../lib/xrk-parser';
import type { ActiveChannel, DerivedChannel } from '../../lib/useXRKStore';
import { resolveChannel, resolveSamples, ensurePlotly, getPlotlyColors } from './analysis-helpers';
import { fitPlotlyToFrame, usePlotlyFrameSize } from './plotly-frame';
import { useDisplaySamples } from '../../lib/useDisplaySamples';
import { sampleLowerBound } from '../../lib/binary-search';

export function XYPlotTab({ session, activeChannels, xChannelId, yChannelId, onChannelChange, derivedChannels, derivedSamplesMap, theme }: {
  session: XRKSession;
  activeChannels: ActiveChannel[];
  xChannelId: number | null;
  yChannelId: number | null;
  onChannelChange: (xId: number | null, yId: number | null) => void;
  derivedChannels?: DerivedChannel[];
  derivedSamplesMap?: Map<number, ChannelSample[]>;
  theme?: 'dark' | 'light';
}) {
  const display = useDisplaySamples();
  const frameRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<HTMLDivElement>(null);
  const plottedEl = useRef<HTMLDivElement | null>(null);
  usePlotlyFrameSize(frameRef, chartRef);

  const activeChannelIdsWithData = activeChannels
    .filter(ac => resolveSamples(ac.channelId, session, derivedSamplesMap, display, derivedChannels).length > 0)
    .map(ac => ac.channelId);
  const hasValidX = xChannelId != null && activeChannelIdsWithData.includes(xChannelId);
  const effectiveXId = hasValidX ? xChannelId : activeChannelIdsWithData[0] ?? null;
  const hasValidY = yChannelId != null && activeChannelIdsWithData.includes(yChannelId);
  const fallbackY = activeChannelIdsWithData.find(id => id !== effectiveXId) ?? null;
  const effectiveYId = hasValidY ? yChannelId : fallbackY;
  const xChan = effectiveXId != null ? resolveChannel(effectiveXId, session, derivedChannels, display) : null;
  const yChan = effectiveYId != null ? resolveChannel(effectiveYId, session, derivedChannels, display) : null;
  const yAc = activeChannels.find(ac => ac.channelId === effectiveYId);

  useEffect(() => {
    if (!chartRef.current || !xChan || !yChan) return;

    // Plotly loads lazily; if the tab unmounts (or deps change) before it
    // arrives, don't render into the detached node -- that leaks a chart
    // (and, for scattergl, a WebGL context) that nothing will ever purge.
    let cancelled = false;
    const render = () => {
      const Plotly = (window as any).Plotly;
      if (cancelled || !Plotly || !chartRef.current) return;

      const pc = getPlotlyColors();

      const xSamplesRaw = resolveSamples(xChan.index, session, derivedSamplesMap, display, derivedChannels);
      const ySamplesRaw = resolveSamples(yChan.index, session, derivedSamplesMap, display, derivedChannels);
      if (xSamplesRaw.length === 0 || ySamplesRaw.length === 0) return;

      const xSamples = xSamplesRaw;
      const ySamples = ySamplesRaw;

      const yDuration = ySamples[ySamples.length - 1].timestamp - ySamples[0].timestamp;
      const yMeanDt = ySamples.length > 1 && yDuration > 0 ? yDuration / (ySamples.length - 1) : 1000;
      const maxDeltaMs = Math.max(100, yMeanDt * 2.5);

      const xs: number[] = [];
      const ys: number[] = [];

      for (const xs_sample of xSamples) {
        const ts = xs_sample.timestamp;
        const lo = sampleLowerBound(ySamples, ts);

        let bestIdx = -1;
        let minDiff = Infinity;
        if (lo < ySamples.length) {
          const diff = Math.abs(ySamples[lo].timestamp - ts);
          if (diff < minDiff) {
            minDiff = diff;
            bestIdx = lo;
          }
        }
        if (lo > 0) {
          const diff = Math.abs(ySamples[lo - 1].timestamp - ts);
          if (diff < minDiff) {
            minDiff = diff;
            bestIdx = lo - 1;
          }
        }

        if (bestIdx !== -1 && minDiff <= maxDeltaMs) {
          xs.push(xs_sample.value);
          ys.push(ySamples[bestIdx].value);
        }
      }

      const trace = {
        type: 'scattergl',
        mode: 'markers',
        x: xs,
        y: ys,
        marker: { color: yAc?.color || '#4361ee', size: 3, opacity: 0.6 },
        hovertemplate: `${xChan.shortName}: %{x:.2f}<br>${yChan.shortName}: %{y:.2f}<extra></extra>`,
      };

      const layout = {
        paper_bgcolor: 'transparent',
        plot_bgcolor: 'transparent',
        xaxis: {
          title: `${xChan.shortName}${xChan.units ? ` (${xChan.units})` : ''}`,
          tickfont: { size: 10, color: pc.tickfontColor, family: 'JetBrains Mono' },
          gridcolor: pc.gridcolor,
          zeroline: false,
        },
        yaxis: {
          title: `${yChan.shortName}${yChan.units ? ` (${yChan.units})` : ''}`,
          tickfont: { size: 10, color: pc.tickfontColor, family: 'JetBrains Mono' },
          gridcolor: pc.gridcolor,
          zeroline: false,
        },
        margin: { l: 50, r: 15, t: 15, b: 50 },
        autosize: true,
        font: { family: 'DM Sans', color: pc.fontColor, size: 11 },
        hoverlabel: {
          bgcolor: pc.hoverBg,
          font: { color: pc.hoverText, family: 'JetBrains Mono', size: 11 },
          bordercolor: pc.borderColor,
        },
      };

      const drawn = Plotly.react(chartRef.current, [trace], layout, {
        responsive: true, displayModeBar: false, displaylogo: false,
      });
      plottedEl.current = chartRef.current;
      const fit = () => {
        if (!cancelled && frameRef.current) fitPlotlyToFrame(frameRef.current, chartRef.current);
      };
      fit();
      Promise.resolve(drawn).then(fit);
    };

    ensurePlotly(render);

    // Also runs on unmount, releasing the chart's WebGL/DOM resources.
    return () => {
      cancelled = true;
      const Plotly = (window as any).Plotly;
      if (Plotly && plottedEl.current) {
        Plotly.purge(plottedEl.current);
        plottedEl.current = null;
      }
    };
  // xChan/yChan are rebuilt each render when units convert; key on identity fields.
  }, [session, xChan?.index, xChan?.units, yChan?.index, yChan?.units, yAc, theme, display]);

  const chanOptions = activeChannels.map(ac => {
    const c = resolveChannel(ac.channelId, session, derivedChannels, display);
    const count = resolveSamples(ac.channelId, session, derivedSamplesMap, display, derivedChannels).length;
    if (!c) return null;
    return { id: ac.channelId, label: `${c.shortName}${c.units ? ` (${c.units})` : ''}${count === 0 ? ' \u2014 no data' : ''}`, disabled: count === 0 };
  }).filter(Boolean) as { id: number; label: string; disabled: boolean }[];

  const xHasData = effectiveXId != null ? resolveSamples(effectiveXId, session, derivedSamplesMap, display, derivedChannels).length > 0 : false;
  const yHasData = effectiveYId != null ? resolveSamples(effectiveYId, session, derivedSamplesMap, display, derivedChannels).length > 0 : false;

  return (
    <div className="p-2 flex flex-col gap-2 h-full min-h-0">
      <div className="grid grid-cols-2 gap-2">
        <div>
          <label className="text-xs text-muted-foreground mb-1 block">X Axis</label>
          <select
            value={effectiveXId ?? ''}
            onChange={e => onChannelChange(e.target.value ? Number(e.target.value) : null, effectiveYId)}
            className="w-full bg-muted border border-border rounded-md px-2 py-1.5 text-xs text-foreground focus:outline-none focus:ring-1 focus:ring-ring"
          >
            <option value="">Select...</option>
            {chanOptions.map(c => <option key={c.id} value={c.id} disabled={c.disabled}>{c.label}</option>)}
          </select>
        </div>
        <div>
          <label className="text-xs text-muted-foreground mb-1 block">Y Axis</label>
          <select
            value={effectiveYId ?? ''}
            onChange={e => onChannelChange(effectiveXId, e.target.value ? Number(e.target.value) : null)}
            className="w-full bg-muted border border-border rounded-md px-2 py-1.5 text-xs text-foreground focus:outline-none focus:ring-1 focus:ring-ring"
          >
            <option value="">Select...</option>
            {chanOptions.map(c => <option key={c.id} value={c.id} disabled={c.disabled}>{c.label}</option>)}
          </select>
        </div>
      </div>

      {xChan && yChan && (!xHasData || !yHasData) ? (
        <div className="flex-1 flex items-center justify-center text-muted-foreground text-xs italic">
          {!xHasData && !yHasData
            ? `No data for ${xChan.shortName} or ${yChan.shortName}`
            : !xHasData
            ? `No data for X channel: ${xChan.shortName}`
            : `No data for Y channel: ${yChan.shortName}`}
        </div>
      ) : (
        <div ref={frameRef} data-plot-frame className="relative flex-1 min-h-0 min-w-0">
          <div ref={chartRef} className="absolute inset-0" />
        </div>
      )}

      {(!xChan || !yChan) && (
        <div className="flex items-center justify-center h-32 text-muted-foreground text-xs">
          Select two channels to compare
        </div>
      )}
    </div>
  );
}
