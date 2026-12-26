import { lazy, Suspense, useLayoutEffect, useRef, useState, type ComponentProps } from 'react';
import type { XRKSession } from '../lib/xrk-parser';
import type { ActiveChannel, AnalysisTab, TimeRange, DerivedChannel } from '../lib/useXRKStore';
import type { ChannelSample } from '../lib/xrk-parser';
import { BarChart3, Activity, ScatterChart, Timer, MapPin, type LucideIcon } from 'lucide-react';
import { StatsTab } from './analysis/StatsTab';
import { LapAnalysisTab } from './analysis/LapAnalysisTab';
import { HistogramTab } from './analysis/HistogramTab';
import { XYPlotTab } from './analysis/XYPlotTab';
import { useCursorTime, type CursorStore } from '../lib/cursorStore';
import type { Theme } from '../lib/useTheme';

interface AnalysisPanelProps {
  session: XRKSession;
  activeChannels: ActiveChannel[];
  viewRange: TimeRange | null;
  analysisTab: AnalysisTab;
  onTabChange: (t: AnalysisTab) => void;
  histogramChannelId: number | null;
  onHistogramChannelChange: (id: number | null) => void;
  xyXChannelId: number | null;
  xyYChannelId: number | null;
  onXYChannelChange: (xId: number | null, yId: number | null) => void;
  derivedChannels: DerivedChannel[];
  derivedSamplesMap: Map<number, ChannelSample[]>;
  onNavigateToTime?: (timestampMs: number) => void;
  /** Live chart cursor; only the GPS marker subscribes to it. */
  cursorStore: CursorStore;
  theme: Theme;
  selectedLaps: number[];
  onToggleLap: (index: number) => void;
  onSetSelectedLaps: (indices: number[]) => void;
}

const GPSMapView = lazy(() => import('./GPSMapView').then(m => ({ default: m.GPSMapView })));

/** GPS map that follows the live cursor. Subscribing here, and not in the
 *  panel, keeps a mouse move over the chart from re-rendering the other tabs. */
function LiveCursorGPSMap({ cursorStore, ...rest }: { cursorStore: CursorStore } & Omit<ComponentProps<typeof GPSMapView>, 'cursorTime'>) {
  return <GPSMapView {...rest} cursorTime={useCursorTime(cursorStore)} />;
}

const TABS: { id: AnalysisTab; label: string; icon: LucideIcon }[] = [
  { id: 'stats', label: 'Stats', icon: Activity },
  { id: 'lapanalysis', label: 'Laps', icon: Timer },
  { id: 'histogram', label: 'Histogram', icon: BarChart3 },
  { id: 'xyplot', label: 'XY Plot', icon: ScatterChart },
  { id: 'gps', label: 'GPS', icon: MapPin },
];

export function AnalysisPanel({
  session,
  activeChannels,
  viewRange,
  analysisTab,
  onTabChange,
  histogramChannelId,
  onHistogramChannelChange,
  xyXChannelId,
  xyYChannelId,
  onXYChannelChange,
  derivedChannels,
  derivedSamplesMap,
  onNavigateToTime,
  cursorStore,
  theme,
  selectedLaps,
  onToggleLap,
  onSetSelectedLaps,
}: AnalysisPanelProps) {
  // Tabs are flex-1 but long labels widen theirs, so the indicator follows the
  // active button's measured box rather than assuming equal widths.
  const barRef = useRef<HTMLDivElement>(null);
  const [indicator, setIndicator] = useState<{ left: number; width: number } | null>(null);
  useLayoutEffect(() => {
    const bar = barRef.current;
    if (!bar) return;
    const measure = () => {
      const active = bar.querySelector<HTMLElement>(`[data-tab-id="${analysisTab}"]`);
      setIndicator(active ? { left: active.offsetLeft, width: active.offsetWidth } : null);
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(bar);
    return () => ro.disconnect();
  }, [analysisTab]);

  return (
    <div className="flex flex-col h-full bg-card border-l border-border overflow-hidden">
      <div ref={barRef} className="relative flex-shrink-0 flex border-b border-border">
        {TABS.map(tab => {
          const Icon = tab.icon;
          return (
            <button
              key={tab.id}
              data-tab-id={tab.id}
              onClick={() => onTabChange(tab.id)}
              className={`flex-1 flex flex-col items-center gap-0.5 py-2 px-1 text-xs transition-colors border-b-2 border-transparent
                ${analysisTab === tab.id
                  ? 'text-primary-text bg-primary/5'
                  : 'text-muted-foreground hover:text-foreground hover:bg-muted/30'
                }`}
            >
              <Icon className="w-3.5 h-3.5" />
              {tab.label}
            </button>
          );
        })}
        {/* Active-tab indicator slides between tabs instead of jumping. */}
        {indicator && (
          <span
            aria-hidden
            data-tab-indicator
            className="qs-indicator absolute bottom-0 left-0 h-0.5 bg-primary pointer-events-none"
            style={{ width: indicator.width, transform: `translateX(${indicator.left}px)` }}
          />
        )}
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain">
        <div key={analysisTab} className="qs-fade-in h-full min-h-0">
        {analysisTab === 'stats' && (
          <StatsTab session={session} activeChannels={activeChannels} viewRange={viewRange} derivedChannels={derivedChannels} derivedSamplesMap={derivedSamplesMap} onNavigateToTime={onNavigateToTime} />
        )}
        {analysisTab === 'lapanalysis' && (
          <LapAnalysisTab
            session={session}
            activeChannels={activeChannels}
            derivedChannels={derivedChannels}
            derivedSamplesMap={derivedSamplesMap}
            selectedLaps={selectedLaps}
            onToggleLap={onToggleLap}
            onSetSelectedLaps={onSetSelectedLaps}
          />
        )}
        {analysisTab === 'histogram' && (
          <HistogramTab
            session={session}
            activeChannels={activeChannels}
            channelId={histogramChannelId}
            onChannelChange={onHistogramChannelChange}
            derivedChannels={derivedChannels}
            derivedSamplesMap={derivedSamplesMap}
            theme={theme}
          />
        )}
        {analysisTab === 'xyplot' && (
          <XYPlotTab
            session={session}
            activeChannels={activeChannels}
            xChannelId={xyXChannelId}
            yChannelId={xyYChannelId}
            onChannelChange={onXYChannelChange}
            derivedChannels={derivedChannels}
            derivedSamplesMap={derivedSamplesMap}
            theme={theme}
          />
        )}
        {analysisTab === 'gps' && (
          <Suspense fallback={null}>
            <LiveCursorGPSMap
              cursorStore={cursorStore}
              sessionKey={session.metadata}
              lapMarkers={session.lapMarkers}
              session={session}
              selectedLaps={selectedLaps}
              derivedChannels={derivedChannels}
              derivedSamplesMap={derivedSamplesMap}
            />
          </Suspense>
        )}
        </div>
      </div>
    </div>
  );
}
