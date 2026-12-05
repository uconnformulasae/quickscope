import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { buildLapWindows } from './lib/lap-compare';
import { useSessionViewPersistence } from './lib/useSessionViewPersistence';
import { applyChannelColors } from './lib/channelColors';
import { usePreferences } from './lib/usePreferences';
import { uploadFile, fetchChannelData, fetchLaps, listSessions, setDataSession, updateSessionVideo, type SessionInfo, type AimStatus, type LocalSession } from './lib/api';
import { isVideoFileName, pathForVideoFile } from './lib/video-sync';
import { pathStem, quickscopeSessionExportBaseName, sanitizeExportFilePart } from './lib/sessionDisplayName';
import { useAppState } from './lib/useXRKStore';
import { useTheme } from './lib/useTheme';
import { useSidebarWidths, LEFT_SIDEBAR, RIGHT_SIDEBAR } from './lib/useSidebarWidths';
import type { DerivedChannel, ViewMode } from './lib/useXRKStore';
import type { XRKSession, ChannelDef, ChannelSample } from './lib/xrk-parser';
import { resolveLogStartMs } from './lib/time-format';
import { resolveChartColor } from './lib/chart-utils';
import { ChannelSidebar } from './components/ChannelSidebar';
import { TelemetryChart } from './components/TelemetryChart';
import { TableView } from './components/TableView';
import { AnalysisPanel } from './components/AnalysisPanel';
import { SessionHeader } from './components/SessionHeader';
import { DerivedChannelDialog } from './components/DerivedChannelDialog';
import { ExportDialog } from './components/ExportDialog';
import { SessionInfoModal } from './components/SessionInfoModal';
import { SessionBrowser } from './components/SessionBrowser';
import { SessionVideoPanel } from './components/SessionVideoPanel';
import { SettingsDialog } from './components/SettingsDialog';
import { LiveView } from './components/LiveView';
import { Presence } from './lib/motion';
import { ResizeHandle } from './components/ResizeHandle';
import { Upload } from 'lucide-react';
import { formatRate } from './lib/format-bytes';

type View = 'browser' | 'analysis' | 'live';

function isAimLogFile(file: File): boolean {
  const name = file.name.toLowerCase();
  return name.endsWith('.xrk') || name.endsWith('.xrz');
}

export default function App() {
  const app = useAppState();
  const { prefs } = usePreferences();
  const persistView = useSessionViewPersistence(app);
  const {
    state,
    derivedSamplesMap,
    cursorStore,
    setSession,
    setLoading,
    setError,
    setProgress,
    toggleChannel,
    clearActiveChannels,
    setViewRange,
    setCursorTime,
    setAnalysisTab,
    setChannelSearch,
    setShowOnlyWithData,
    toggleLeftSidebar,
    toggleRightSidebar,
    setHistogramChannel,
    setXYChannels,
    clearSession,
    setChannelSamples,
    getSessionGeneration,
    isCurrentSession,
    beginSessionChange,
    addDerivedChannel,
    removeDerivedChannel,
    updateDerivedChannel,
    previewDerivedChannel,
    setChartMode,
    setViewMode,
    toggleLapSelected,
    setSelectedLaps,
  } = app;

  const clearLapSelection = useCallback(() => setSelectedLaps([]), [setSelectedLaps]);

  // Selecting exactly one lap zooms the chart to it (keyed on the selection,
  // so the user can still pan/zoom afterwards).
  const lapSession = state.session;
  useEffect(() => {
    if (!lapSession || state.selectedLaps.length !== 1) return;
    const lap = buildLapWindows(lapSession.lapMarkers)[state.selectedLaps[0]];
    if (lap) setViewRange({ startMs: lap.startMs, endMs: lap.endMs });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.selectedLaps]);

  const { theme, toggleTheme } = useTheme();
  const { widths, setLeftWidth, setRightWidth } = useSidebarWidths();
  const leftPanelRef = useRef<HTMLDivElement>(null);
  const rightPanelRef = useRef<HTMLDivElement>(null);

  // View state
  const [view, setView] = useState<View>('browser');
  const [settingsOpen, setSettingsOpen] = useState(false);
  /** AiM device from session browser status when user opens Live (avoids re-probing). */
  const [liveAimDevice, setLiveAimDevice] = useState<AimStatus['device']>(null);

  // Dialog state
  const [derivedDialogOpen, setDerivedDialogOpen] = useState(false);
  const [editingDerived, setEditingDerived] = useState<DerivedChannel | undefined>(undefined);
  const [exportDialogOpen, setExportDialogOpen] = useState(false);
  const [sessionInfoOpen, setSessionInfoOpen] = useState(false);

  // Session ID from backend
  const [loadedSessionId, setLoadedSessionId] = useState<string | null>(null);
  const [loadedSessionSource, setLoadedSessionSource] = useState<LocalSession['source']>('manual_upload');
  const [loadedSessionExportBase, setLoadedSessionExportBase] = useState<string | null>(null);
  const [videoLink, setVideoLink] = useState<{
    path: string | null;
    offsetSec: number;
    objectUrl: string | null;
  }>({ path: null, offsetSec: 0, objectUrl: null });
  const seekVideoRef = useRef<(sessionTimeSec: number) => void>(() => {});
  const videoRequestRef = useRef(0);
  const [videoFile, setVideoFile] = useState<File | null>(null);

  // Drag over state for chart area
  const [isDragOver, setIsDragOver] = useState(false);

  // The linked video is stored on the session. A blob URL is only for a browser
  // that cannot see the real file path, and it does not survive a reload.
  useEffect(() => {
    const request = ++videoRequestRef.current;
    setVideoFile(null);
    if (!loadedSessionId) {
      setVideoLink((prev) => {
        if (prev.objectUrl) URL.revokeObjectURL(prev.objectUrl);
        return { path: null, offsetSec: 0, objectUrl: null };
      });
      return;
    }
    let cancelled = false;
    listSessions()
      .then((sessions) => {
        if (cancelled || videoRequestRef.current !== request) return;
        const found = sessions.find((item) => item.id === loadedSessionId);
        setVideoLink((prev) => {
          if (prev.objectUrl) URL.revokeObjectURL(prev.objectUrl);
          return {
            path: found?.video_path ?? null,
            offsetSec: found?.video_offset_s ?? 0,
            objectUrl: null,
          };
        });
      })
      .catch((err) => console.error('Failed to load linked video:', err));
    return () => { cancelled = true; };
  }, [loadedSessionId]);

  /** Build XRKSession from backend SessionInfo and switch to analysis view.
   *  `generation` comes from beginSessionChange(); if another load starts
   *  while this one is fetching, this one stops and leaves the screen alone. */
  const buildAndSetSession = useCallback(async (
    info: SessionInfo, fileName: string, viewKey: string, generation: number,
  ) => {
    const nameMap = new Map<string, number>();
    for (const ch of info.channels) {
      nameMap.set(ch.name, ch.index);
    }

    const channels = new Map<number, ChannelDef>();
    for (const ch of info.channels) {
      channels.set(ch.index, {
        index: ch.index,
        shortName: ch.name,
        longName: ch.name,
        sampleRateRaw: ch.sampleRateHz > 0 ? Math.round(1e6 / ch.sampleRateHz) : 0,
        sampleRateHz: ch.sampleRateHz,
        units: ch.units,
        color: ch.color,
        fileSampleCount: ch.sampleCount,
      });
    }

    const channelsWithData = info.channels.filter(ch => ch.sampleCount > 0);
    const firstFive = channelsWithData.slice(0, 5).map(ch => ch.name);

    const samples = new Map<number, ChannelSample[]>();
    for (const ch of info.channels) {
      samples.set(ch.index, []);
    }

    if (firstFive.length > 0) {
      setProgress({ stage: 'Loading channel data...', percent: 70 });
      const dataMap = await fetchChannelData(firstFive);
      if (!isCurrentSession(generation)) return;
      dataMap.forEach((data, name) => {
        const idx = nameMap.get(name);
        if (idx !== undefined) {
          const channelSamples: ChannelSample[] = data.timestamps.map((t: number, i: number) => ({
            timestamp: t,
            value: data.values[i],
          }));
          samples.set(idx, channelSamples);
        }
      });
    }

    setProgress({ stage: 'Detecting laps...', percent: 85 });
    let lapMarkers: { timestamp: number; lapNumber: number }[] = [];
    let lapSource: 'device' | 'gps_auto' | 'beacon_auto' | 'none' = 'none';
    try {
      const lapsResp = await fetchLaps();
      lapSource = lapsResp.source;
      // The device returns startTime/endTime per lap in milliseconds; the
      // chart's lapMarkers convention is one marker per lap boundary.
      // Use startTime of each lap; the last lap's endTime closes the set.
      if (lapsResp.laps.length > 0) {
        lapMarkers = lapsResp.laps.map(l => ({
          timestamp: l.startTime,
          lapNumber: l.lapNumber,
        }));
        const last = lapsResp.laps[lapsResp.laps.length - 1];
        lapMarkers.push({ timestamp: last.endTime, lapNumber: last.lapNumber + 1 });
      }
    } catch {
      // Non-fatal: leave laps empty. The Lap tab will show "no markers".
    }
    if (!isCurrentSession(generation)) return;

    const session: XRKSession = {
      metadata: {
        vehicle: info.metadata.vehicle || 'Unknown',
        driver: info.metadata.driver || 'Unknown',
        date: info.metadata.date || 'Unknown',
        time: info.metadata.time || 'Unknown',
        venue: info.metadata.venue || 'Unknown',
        championship: info.metadata.championship || 'Unknown',
        sessionType: info.metadata.sessionType || 'Unknown',
      },
      channels,
      samples,
      lapMarkers,
      lapSource,
      durationMs: info.durationMs,
      totalSamples: info.totalSamples,
      logStartMs: resolveLogStartMs(info.recordedAt, info.metadata.date, info.metadata.time),
    };

    // Reopening a session restores its channels/view (saved per session key).
    persistView.beginSession(viewKey);
    setSession(session, fileName);
    setView('analysis');
  }, [setSession, setProgress, persistView, isCurrentSession]);

  /** Called when session browser loads a session */
  const handleSessionLoaded = useCallback(async (
    info: SessionInfo,
    sessionId: string,
    fileName: string,
    source: LocalSession['source'],
    displayName: string,
  ) => {
    const generation = beginSessionChange();
    setDataSession(sessionId);
    setLoadedSessionId(sessionId);
    setLoadedSessionSource(source);
    setLoadedSessionExportBase(
      sanitizeExportFilePart(quickscopeSessionExportBaseName(displayName)),
    );
    setLoading(true);
    setProgress({ stage: 'Building session...', percent: 50 });
    try {
      await buildAndSetSession(info, fileName, sessionId, generation);
    } catch (err) {
      const message = `Failed to load session: ${err instanceof Error ? err.message : String(err)}`;
      if (isCurrentSession(generation)) setError(message);
      // The browser view doesn't render the store's loadError; hand the
      // failure back so the session browser can show it.
      throw new Error(message);
    }
  }, [buildAndSetSession, setLoading, setProgress, setError, beginSessionChange, isCurrentSession]);

  // Analysis-view loads. Several files can be picked or dropped together; each
  // one finishes (upload and open) before the next starts, because the backend
  // has a single active session.
  const fileQueueRef = useRef<File[]>([]);
  const fileDrainingRef = useRef(false);

  const drainFileQueue = useCallback(async () => {
    if (fileDrainingRef.current) return;
    fileDrainingRef.current = true;
    let completed = 0;
    try {
      while (fileQueueRef.current.length > 0) {
        const file = fileQueueRef.current.shift()!;
        const position = completed + 1;
        const queueLabel = () => {
          const count = position + fileQueueRef.current.length;
          return count > 1 ? `${file.name} (${position} of ${count}) — ` : '';
        };
        const generation = beginSessionChange();
        setLoading(true);
        setProgress({ stage: `${queueLabel()}Uploading to backend...`, percent: 1 });

        try {
          const info = await uploadFile(file, (p) => {
            if (!isCurrentSession(generation)) return;
            // Map upload bytes to 1..40% of overall progress; the rest is parsing.
            const uploadPct = p.total > 0 ? (p.loaded / p.total) * 40 : 0;
            const eta = p.etaSec >= 0 && p.etaSec < 600 ? `, ${p.etaSec.toFixed(0)}s left` : '';
            setProgress({
              stage: `${queueLabel()}Uploading ${(p.loaded / 1e6).toFixed(1)}/${(p.total / 1e6).toFixed(1)} MB at ${formatRate(p.ratePerSec)}${eta}`,
              percent: Math.max(1, Math.min(40, uploadPct)),
            });
          });
          if (!isCurrentSession(generation)) {
            fileQueueRef.current = [];
            return;
          }
          setProgress({ stage: `${queueLabel()}Fetching channel data...`, percent: 50 });
          setDataSession(info.sessionId ?? null);
          setLoadedSessionId(info.sessionId ?? null);
          setLoadedSessionSource('manual_upload');
          setLoadedSessionExportBase(sanitizeExportFilePart(pathStem(file.name)));
          await buildAndSetSession(info, file.name, info.sessionId ?? file.name, generation);
          if (!isCurrentSession(generation)) {
            fileQueueRef.current = [];
            return;
          }
          completed += 1;
        } catch (err) {
          if (!isCurrentSession(generation)) {
            fileQueueRef.current = [];
            return;
          }
          setError(`Failed to upload ${file.name}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    } finally {
      fileDrainingRef.current = false;
    }
    if (fileQueueRef.current.length > 0) void drainFileQueue();
  }, [setLoading, setProgress, buildAndSetSession, setError, beginSessionChange, isCurrentSession]);

  /** Called when user uploads a file from the analysis view header */
  const handleFileSelected = useCallback((file: File) => {
    if (!isAimLogFile(file)) return;
    fileQueueRef.current.push(file);
    void drainFileQueue();
  }, [drainFileQueue]);

  const handleBackToBrowser = useCallback(() => {
    setDataSession(null);
    setLoadedSessionId(null);
    setLoadedSessionExportBase(null);
    clearSession();
    persistView.endSession();
    setView('browser');
  }, [clearSession, persistView]);

  // Lazy fetch channel data when a channel is activated
  const handleToggleChannel = useCallback(async (channelId: number, color: string) => {
    const isActive = state.activeChannels.some(c => c.channelId === channelId);
    if (isActive) {
      toggleChannel(channelId, color);
      return;
    }

    const existingSamples = state.session?.samples.get(channelId);
    if (existingSamples && existingSamples.length > 0) {
      toggleChannel(channelId, color);
      return;
    }

    const channelDef = state.session?.channels.get(channelId);
    if (!channelDef) {
      toggleChannel(channelId, color);
      return;
    }

    // Channel indices are reused between sessions: if another session is
    // loaded while this fetch is out, the result belongs to neither.
    const generation = getSessionGeneration();
    try {
      const dataMap = await fetchChannelData([channelDef.shortName]);
      if (!isCurrentSession(generation)) return;
      const data = dataMap.get(channelDef.shortName);
      if (data) {
        const channelSamples: ChannelSample[] = data.timestamps.map((t: number, i: number) => ({
          timestamp: t,
          value: data.values[i],
        }));
        setChannelSamples(channelId, channelSamples, generation);
      }
    } catch (err) {
      console.error('Failed to fetch channel data:', err);
    }
    if (!isCurrentSession(generation)) return;

    toggleChannel(channelId, color);
  }, [state.activeChannels, state.session, toggleChannel, setChannelSamples, getSessionGeneration, isCurrentSession]);

  const handleOpenCreateDerived = useCallback(() => {
    setEditingDerived(undefined);
    setDerivedDialogOpen(true);
  }, []);

  const handleEditDerived = useCallback((dc: DerivedChannel) => {
    setEditingDerived(dc);
    setDerivedDialogOpen(true);
  }, []);

  const handleCloseDerivedDialog = useCallback(() => {
    setDerivedDialogOpen(false);
    setEditingDerived(undefined);
  }, []);

  const handleNavigateToTime = useCallback((timestampMs: number) => {
    if (!state.session) return;
    // Targets are session times; compare mode's timeline is lap-relative.
    if (state.selectedLaps.length >= 2) setSelectedLaps([]);
    const durationMs = state.session.durationMs;
    const tSec = timestampMs / 1000;
    const durationSec = durationMs / 1000;
    setCursorTime(tSec);
    seekVideoRef.current(tSec);
    const currentRange = state.viewRange;
    const isVisible = currentRange
      ? (timestampMs >= currentRange.startMs && timestampMs <= currentRange.endMs)
      : true;
    if (!isVisible) {
      const windowHalf = durationSec * 0.1;
      let newStart = Math.max(0, tSec - windowHalf);
      let newEnd = Math.min(durationSec, tSec + windowHalf);
      setViewRange({ startMs: newStart * 1000, endMs: newEnd * 1000 });
    }
  }, [state.session, state.viewRange, setCursorTime, setViewRange, state.selectedLaps, setSelectedLaps]);

  const handlePreviewDerived = useCallback((def: Omit<DerivedChannel, 'id' | 'color'>) => {
    return previewDerivedChannel(def, editingDerived?.id);
  }, [previewDerivedChannel, editingDerived]);

  const handleSubmitDerived = useCallback((def: Omit<DerivedChannel, 'id' | 'color'>) => {
    if (editingDerived) {
      return updateDerivedChannel(editingDerived.id, def);
    }
    return addDerivedChannel(def);
  }, [editingDerived, addDerivedChannel, updateDerivedChannel]);

  const handleFileRenamed = useCallback((newFileName: string) => {
    if (!state.session) return;
    // setSession resets the view; re-apply the saved one so a rename keeps it.
    persistView.beginSession(loadedSessionId ?? state.fileName ?? newFileName);
    setSession(state.session, newFileName);
  }, [state.session, state.fileName, loadedSessionId, setSession, persistView]);

  // Drag-and-drop handlers for the chart area
  const handleDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (e.dataTransfer.types.includes('Files')) {
      setIsDragOver(true);
    }
  }, []);

  const handleDragLeave = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    setIsDragOver(false);
  }, []);

  const saveVideoOffset = useCallback((offsetSec: number) => {
    setVideoLink((prev) => ({ ...prev, offsetSec }));
    if (!loadedSessionId) return;
    void updateSessionVideo(loadedSessionId, { offset_s: offsetSec }).catch((err) => {
      setError(err instanceof Error ? err.message : 'Failed to save video offset');
    });
  }, [loadedSessionId, setError]);

  const attachVideoFile = useCallback((file: File) => {
    if (!isVideoFileName(file.name) || !loadedSessionId) return;
    videoRequestRef.current += 1;
    setVideoFile(file);
    const diskPath = pathForVideoFile(file);
    const offsetSec = videoLink.offsetSec;
    if (diskPath) {
      void updateSessionVideo(loadedSessionId, { path: diskPath, offset_s: offsetSec })
        .then((updated) => {
          setVideoLink((prev) => {
            if (prev.objectUrl) URL.revokeObjectURL(prev.objectUrl);
            return {
              path: updated.video_path ?? diskPath,
              offsetSec: updated.video_offset_s ?? prev.offsetSec,
              objectUrl: null,
            };
          });
        })
        .catch((err) => {
          setError(err instanceof Error ? err.message : 'Failed to attach video');
        });
      return;
    }
    const objectUrl = URL.createObjectURL(file);
    void updateSessionVideo(loadedSessionId, { offset_s: offsetSec }).catch((err) => {
      setError(err instanceof Error ? err.message : 'Failed to save video offset');
    });
    setVideoLink((prev) => {
      if (prev.objectUrl) URL.revokeObjectURL(prev.objectUrl);
      return { ...prev, objectUrl };
    });
  }, [loadedSessionId, videoLink.offsetSec, setError]);

  const removeVideo = useCallback(() => {
    if (!loadedSessionId) return;
    videoRequestRef.current += 1;
    setVideoFile(null);
    void updateSessionVideo(loadedSessionId, { path: null, offset_s: 0 })
      .then(() => {
        setVideoLink((prev) => {
          if (prev.objectUrl) URL.revokeObjectURL(prev.objectUrl);
          return { path: null, offsetSec: 0, objectUrl: null };
        });
      })
      .catch((err) => {
        setError(err instanceof Error ? err.message : 'Failed to remove video');
      });
  }, [loadedSessionId, setError]);

  const handleDrop = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragOver(false);
    for (const file of Array.from(e.dataTransfer.files ?? [])) {
      if (isVideoFileName(file.name)) attachVideoFile(file);
      else handleFileSelected(file);
    }
  }, [handleFileSelected, attachVideoFile]);

  const { session, activeChannels: rawActiveChannels, leftSidebarOpen, rightSidebarOpen } = state;

  // Resolve channel colors for current theme (dark colors need darker variants on light bg)
  // (and custom colours the user picked for this theme, by channel name).
  const activeChannels = useMemo(
    () => session
      ? applyChannelColors(rawActiveChannels, session, state.derivedChannels, theme, prefs.channelColors)
      : rawActiveChannels.map(ac => ({ ...ac, color: resolveChartColor(ac.color, theme) })),
    [rawActiveChannels, session, state.derivedChannels, theme, prefs.channelColors],
  );

  // ─── Session Browser View ──────────────────────────────────────────────────
  if (view === 'browser') {
    return (
      <div className="flex flex-col h-full bg-background overflow-hidden relative">
        <SessionBrowser
          onSessionLoaded={handleSessionLoaded}
          onOpenSettings={() => setSettingsOpen(true)}
          onOpenLive={(device) => {
            setLiveAimDevice(device);
            setView('live');
          }}
          theme={theme}
          onToggleTheme={toggleTheme}
        />
        <Presence show={settingsOpen}>{settingsOpen && <SettingsDialog onClose={() => setSettingsOpen(false)} />}</Presence>
      </div>
    );
  }

  // ─── Live View ─────────────────────────────────────────────────────────────
  if (view === 'live') {
    return (
      <div className="flex flex-col h-full bg-background overflow-hidden">
        <LiveView onBack={() => setView('browser')} aimDevice={liveAimDevice} />
      </div>
    );
  }

  // ─── Analysis View (existing) ──────────────────────────────────────────────
  return (
    <div className="flex flex-col h-full bg-background overflow-hidden">
      {/* Top bar */}
      <SessionHeader
        session={session}
        fileName={state.fileName}
        leftOpen={leftSidebarOpen}
        rightOpen={rightSidebarOpen}
        onToggleLeft={toggleLeftSidebar}
        onToggleRight={toggleRightSidebar}
        onFileSelected={handleFileSelected}
        onExportOpen={session ? () => setExportDialogOpen(true) : undefined}
        totalSamples={session?.totalSamples ?? 0}
        onBack={handleBackToBrowser}
        theme={theme}
        onToggleTheme={toggleTheme}
        viewMode={state.viewMode}
        onViewModeChange={setViewMode}
        onSessionInfoOpen={session ? () => setSessionInfoOpen(true) : undefined}
      />

      {/* Main layout */}
      <div className="flex flex-1 min-h-0 overflow-hidden">
        {/* Left sidebar -- channel picker */}
        {leftSidebarOpen && (
          <div
            ref={leftPanelRef}
            style={{ width: widths.left }}
            className="qs-slide-in-left flex-shrink-0 overflow-hidden"
          >
            {session ? (
              <ChannelSidebar
                session={session}
                activeChannels={activeChannels}
                derivedChannels={state.derivedChannels}
                derivedSamplesMap={derivedSamplesMap}
                onToggleChannel={handleToggleChannel}
                onClearChannels={clearActiveChannels}
                onRemoveDerived={removeDerivedChannel}
                onEditDerived={handleEditDerived}
                onCreateDerived={handleOpenCreateDerived}
                search={state.channelSearch}
                onSearchChange={setChannelSearch}
                showOnlyWithData={state.showOnlyWithData}
                onShowOnlyWithDataChange={setShowOnlyWithData}
                chartMode={state.chartMode}
                onChartModeChange={setChartMode}
                theme={theme}
              />
            ) : (
              <div className="flex items-center justify-center h-full bg-card border-r border-border">
                <p className="text-xs text-muted-foreground text-center px-3">Load a file to see channels</p>
              </div>
            )}
          </div>
        )}

        {leftSidebarOpen && (
          <ResizeHandle
            side="left"
            panelRef={leftPanelRef}
            width={widths.left}
            bounds={LEFT_SIDEBAR}
            onCommit={setLeftWidth}
            label="Resize channel sidebar"
          />
        )}

        {/* Main chart area */}
        <div
          data-chart-area="true"
          className="flex-1 min-w-0 flex flex-col overflow-hidden bg-background relative"
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
        >
          {session && (
            <SessionVideoPanel
              sessionId={loadedSessionId}
              sessionDurationSec={session.durationMs / 1000}
              cursorStore={cursorStore}
              videoPath={videoLink.path}
              objectUrl={videoLink.objectUrl}
              offsetSec={videoLink.offsetSec}
              linkPaused={state.selectedLaps.length >= 2}
              seekVideoRef={seekVideoRef}
              sourceFile={videoFile}
              onAttach={attachVideoFile}
              onOffsetChange={saveVideoOffset}
              onRemove={removeVideo}
            />
          )}
          {session ? (
            state.viewMode === 'table' ? (
              <TableView
                session={session}
                activeChannels={activeChannels}
                derivedChannels={state.derivedChannels}
                derivedSamplesMap={derivedSamplesMap}
              />
            ) : (
              <TelemetryChart
                session={session}
                activeChannels={activeChannels}
                viewRange={state.viewRange}
                onViewRangeChange={setViewRange}
                derivedChannels={state.derivedChannels}
                derivedSamplesMap={derivedSamplesMap}
                cursorStore={cursorStore}
                onCursorTimeChange={setCursorTime}
                onCursorSeek={(t) => {
                  if (state.selectedLaps.length >= 2) return;
                  seekVideoRef.current(t);
                }}
                chartMode={state.chartMode}
                fileName={state.fileName}
                selectedLaps={state.selectedLaps}
                onClearLapSelection={clearLapSelection}
              />
            )
          ) : (
            /* Empty state -- no file loaded */
            <div className={`flex-1 flex flex-col items-center justify-center gap-4 transition-colors ${isDragOver ? 'bg-primary/5' : ''}`}>
              {state.isLoading ? (
                <div className="flex flex-col items-center gap-3">
                  <div className="w-8 h-8 border-2 border-primary/30 border-t-primary rounded-full animate-spin" />
                  <div className="text-center">
                    <p className="text-sm text-foreground font-medium">
                      {state.parseProgress?.stage ?? 'Loading...'}
                    </p>
                    {state.parseProgress?.percent != null && (
                      <p className="text-xs text-muted-foreground mt-1">{state.parseProgress.percent}%</p>
                    )}
                  </div>
                </div>
              ) : state.loadError ? (
                <div className="max-w-sm text-center">
                  <p className="text-sm font-medium text-red-500 dark:text-red-400 mb-1">Failed to load file</p>
                  <p className="text-xs text-muted-foreground">{state.loadError}</p>
                </div>
              ) : (
                <div className={`flex flex-col items-center gap-3 p-8 rounded-xl border-2 border-dashed transition-colors ${isDragOver ? 'border-primary/60 bg-primary/5' : 'border-border/40'}`}>
                  <div className="w-12 h-12 rounded-full bg-muted/40 border border-border flex items-center justify-center">
                    <Upload className="w-5 h-5 text-muted-foreground" />
                  </div>
                  <div className="text-center">
                    <p className="text-sm font-medium text-foreground">No file loaded</p>
                    <p className="text-xs text-muted-foreground mt-1">
                      Click <span className="font-medium text-foreground">Load File</span> or drop <span className="font-mono text-xs text-primary-text/80">.xrk</span> files here
                    </p>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Drag overlay indicator */}
          {isDragOver && session && (
            <div className="absolute inset-0 bg-primary/10 border-2 border-dashed border-primary/50 flex items-center justify-center pointer-events-none z-10">
              <div className="bg-card/90 rounded-xl px-6 py-4 text-center">
                <Upload className="w-6 h-6 text-primary-text mx-auto mb-2" />
                <p className="text-sm font-medium text-foreground">Drop .xrk files to load</p>
              </div>
            </div>
          )}
        </div>

        {/* Right sidebar -- analysis */}
        {rightSidebarOpen && session && (
          <ResizeHandle
            side="right"
            panelRef={rightPanelRef}
            width={widths.right}
            bounds={RIGHT_SIDEBAR}
            onCommit={setRightWidth}
            label="Resize analysis sidebar"
          />
        )}
        {rightSidebarOpen && session && (
          <div
            ref={rightPanelRef}
            style={{ width: widths.right }}
            className="qs-slide-in-right flex-shrink-0 overflow-hidden"
          >
            <AnalysisPanel
              session={session}
              activeChannels={activeChannels}
              viewRange={state.viewRange}
              analysisTab={state.analysisTab}
              onTabChange={setAnalysisTab}
              histogramChannelId={state.histogramChannelId}
              onHistogramChannelChange={setHistogramChannel}
              xyXChannelId={state.xyXChannelId}
              xyYChannelId={state.xyYChannelId}
              onXYChannelChange={setXYChannels}
              derivedChannels={state.derivedChannels}
              derivedSamplesMap={derivedSamplesMap}
              onNavigateToTime={handleNavigateToTime}
              cursorStore={cursorStore}
              theme={theme}
              selectedLaps={state.selectedLaps}
              onToggleLap={toggleLapSelected}
              onSetSelectedLaps={setSelectedLaps}
            />
          </div>
        )}
      </div>

      {/* Derived channel dialog */}
      <Presence show={!!(derivedDialogOpen && session)}>
        {derivedDialogOpen && session && (
        <DerivedChannelDialog
          session={session}
          editing={editingDerived}
          derivedChannels={state.derivedChannels}
          onClose={handleCloseDerivedDialog}
          onPreview={handlePreviewDerived}
          onSubmit={handleSubmitDerived}
        />
        )}
      </Presence>

      {/* Export CSV dialog */}
      <Presence show={!!(exportDialogOpen && session)}>
        {exportDialogOpen && session && (
        <ExportDialog
          session={session}
          preselectedChannelIds={activeChannels.map(c => c.channelId)}
          fileName={state.fileName}
          exportBaseName={loadedSessionExportBase ?? undefined}
          onClose={() => setExportDialogOpen(false)}
        />
        )}
      </Presence>

      {/* Session Info modal */}
      <Presence show={!!(sessionInfoOpen && session && state.fileName && loadedSessionId)}>
        {sessionInfoOpen && session && state.fileName && loadedSessionId && (
        <SessionInfoModal
          sessionId={loadedSessionId}
          metadata={session.metadata}
          durationMs={session.durationMs}
          lapCount={Math.max(0, session.lapMarkers.length - 1)}
          fileName={state.fileName}
          source={loadedSessionSource}
          onClose={() => setSessionInfoOpen(false)}
          onFileRenamed={handleFileRenamed}
        />
        )}
      </Presence>
    </div>
  );
}
