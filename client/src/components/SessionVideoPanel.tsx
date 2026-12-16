import { useEffect, useMemo, useRef, useState, type MutableRefObject } from 'react';
import { ChevronDown, ChevronRight, Video } from 'lucide-react';
import type { CursorStore } from '../lib/cursorStore';
import { sessionVideoUrl } from '../lib/api';
import { frameRateFromFile, frameRateFromUrl } from '../lib/video-frame-rate';
import { canKeepVideoHandles, pickVideoWithHandle, type VideoFileHandle } from '../lib/videoHandleStore';
import { MIN_CHART_HEIGHT, VIDEO_HEIGHT, useVideoHeight } from '../lib/useVideoHeight';
import { HeightResizeHandle } from './HeightResizeHandle';
import { VideoTelemetryOverlay } from './VideoTelemetryOverlay';
import { useOverlayEnabled } from '../lib/useOverlayEnabled';
import type { OverlayChannel } from '../lib/videoOverlay';
import { formatClockAtVideoStart, offsetForClockAtVideoStart } from '../lib/videoClock';
import { applyOverlaySettings } from '../lib/overlaySettings';
import type { OverlayItem } from '../lib/overlayItems';
import type { OverlaySource } from '../lib/overlaySource';
import { useVideoOverlay } from '../lib/useVideoOverlay';
import { OverlaySettingsMenu } from './OverlaySettingsMenu';
import { useOverlayItemCanvases } from './overlay/useOverlayItemCanvases';
import {
  alignOffsetSec, DEFAULT_FRAME_RATE, formatLogTime, frameStepSec, logTimeAtVideoStart,
  offsetForLogTimeAtVideoStart, parseLogTime, sessionTimeForVideo, videoTimeForSession, type SeekVideo,
} from '../lib/video-sync';

const NO_OVERLAY_CHANNELS: OverlayChannel[] = [];
const NO_ITEMS: OverlayItem[] = [];

interface SessionVideoPanelProps {
  sessionId: string | null;
  sessionDurationSec: number;
  cursorStore: CursorStore;
  videoPath: string | null;
  /** Name the user picked. The stored copy's path is an internal file name. */
  videoName?: string | null;
  objectUrl: string | null;
  offsetSec: number;
  /** Lap compare uses a different clock, so playback stays unlinked. */
  linkPaused: boolean;
  seekVideoRef: MutableRefObject<SeekVideo>;
  /** The picked file, when it is still in memory. Used to read the frame rate without a download. */
  sourceFile?: File | null;
  /** A saved file handle needs one click before the browser reopens it. */
  needsReconnect?: boolean;
  onAttach: (file: File, handle?: VideoFileHandle | null) => void;
  onReconnect?: () => void | Promise<void>;
  /** Open chart channels, in display units, drawn live over the video. */
  overlayChannels?: OverlayChannel[];
  /** The whole log, for opening channels and drawing added items from the overlay menu. */
  overlaySource?: OverlaySource | null;
  /** Wall clock at log start, for the real time of each frame. */
  logStartMs?: number | null;
  /** The graphs are hidden: take the whole column instead of the dragged height. */
  fill?: boolean;
  onOffsetChange: (offsetSec: number) => void;
  onRemove: () => void;
}

/** Video 0:00 as a clock time when the log's start is known, else as log time. */
function formatStartDraft(offsetSec: number, logStartMs: number | null): string {
  return logStartMs == null
    ? formatLogTime(logTimeAtVideoStart(offsetSec))
    : formatClockAtVideoStart(offsetSec, logStartMs);
}

function parseStartDraft(text: string, logStartMs: number | null): number | null {
  if (logStartMs != null) return offsetForClockAtVideoStart(text, logStartMs);
  const logTime = parseLogTime(text);
  return logTime == null ? null : offsetForLogTimeAtVideoStart(logTime);
}

function fileLabel(videoName: string | null, videoPath: string | null, objectUrl: string | null): string {
  if (videoName) return videoName;
  if (videoPath) {
    const parts = videoPath.split(/[/\\]/);
    return parts[parts.length - 1] || videoPath;
  }
  return objectUrl ? 'Attached video' : 'No video';
}

/** Video for the open log. The playhead and the chart cursor share one clock. */
export function SessionVideoPanel({
  sessionId,
  sessionDurationSec,
  cursorStore,
  videoPath,
  videoName = null,
  objectUrl,
  offsetSec,
  linkPaused,
  seekVideoRef,
  sourceFile = null,
  needsReconnect = false,
  onAttach,
  onReconnect,
  overlayChannels = NO_OVERLAY_CHANNELS,
  overlaySource = null,
  logStartMs = null,
  fill = false,
  onOffsetChange,
  onRemove,
}: SessionVideoPanelProps) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const { height: videoHeight, commitHeight } = useVideoHeight();
  const [overlayOn, setOverlayOn] = useOverlayEnabled();
  const overlay = useVideoOverlay();
  const { settings: overlaySettings, layout: overlayLayout } = overlay;
  const [isArranging, setIsArranging] = useState(false);
  const shownOverlay = useMemo(
    () => applyOverlaySettings(overlayChannels, overlaySettings.settings),
    [overlayChannels, overlaySettings.settings],
  );
  const overlayItems = useOverlayItemCanvases(overlayOn ? overlay.items.items : NO_ITEMS, overlaySource);
  const hasOverlayContent = shownOverlay.length > 0 || overlayItems.length > 0;
  // True while a chart click is seeking the video, so that seek doesn't move the cursor again.
  const seekingFromChartRef = useRef(false);
  const [expanded, setExpanded] = useState(true);
  const [missing, setMissing] = useState(false);
  const savedStart = formatStartDraft(offsetSec, logStartMs);
  const [startDraft, setStartDraft] = useState(savedStart);
  // While aligning, the video holds its frame and the next chart click is its match.
  const [aligning, setAligning] = useState(false);
  const [framesPerSecond, setFramesPerSecond] = useState<number>(DEFAULT_FRAME_RATE);
  const [frameRateSource, setFrameRateSource] = useState<'pending' | 'file' | 'fallback'>('pending');
  const frameSec = frameStepSec(framesPerSecond);

  const src = objectUrl ?? (videoPath && sessionId ? sessionVideoUrl(sessionId) : null);

  useEffect(() => {
    setStartDraft(savedStart);
  }, [savedStart]);

  useEffect(() => {
    setMissing(false);
  }, [src]);

  // The file's sample timing is the frame step. It is not editable.
  useEffect(() => {
    if (!sourceFile && !src) {
      setFramesPerSecond(DEFAULT_FRAME_RATE);
      setFrameRateSource('fallback');
      return;
    }
    setFrameRateSource('pending');
    let cancelled = false;
    const detected = sourceFile ? frameRateFromFile(sourceFile) : frameRateFromUrl(src!);
    void detected.then((fps) => {
      if (cancelled) return;
      if (fps == null) {
        setFramesPerSecond(DEFAULT_FRAME_RATE);
        setFrameRateSource('fallback');
        return;
      }
      setFramesPerSecond(fps);
      setFrameRateSource('file');
    }).catch(() => {
      if (cancelled) return;
      setFramesPerSecond(DEFAULT_FRAME_RATE);
      setFrameRateSource('fallback');
    });
    return () => { cancelled = true; };
  }, [src, sourceFile]);

  useEffect(() => {
    seekVideoRef.current = (sessionTimeSec, source = 'navigation') => {
      const video = videoRef.current;
      if (!video) return;
      if (aligning) {
        if (source !== 'chart-click') return;
        setAligning(false);
        onOffsetChange(alignOffsetSec(video.currentTime, sessionTimeSec));
        return;
      }
      // Before metadata, currentTime changes are ignored and would leave the
      // echo guard stuck. loadedmetadata seeks again once the duration is real.
      const duration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : null;
      if (duration == null) return;
      const target = videoTimeForSession(sessionTimeSec, offsetSec, duration);
      if (Math.abs(video.currentTime - target) < 0.04) return;
      seekingFromChartRef.current = true;
      video.currentTime = target;
    };
    return () => {
      seekVideoRef.current = () => {};
    };
  }, [seekVideoRef, offsetSec, aligning, onOffsetChange]);

  const canArrange = Boolean(src) && overlayOn && hasOverlayContent;
  useEffect(() => {
    if (!canArrange) setIsArranging(false);
  }, [canArrange]);

  // Lap compare and a missing video leave nothing to align against.
  useEffect(() => {
    if (linkPaused || !src) setAligning(false);
  }, [linkPaused, src]);

  useEffect(() => {
    if (!aligning) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setAligning(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [aligning]);

  // Keep the frame on the cursor when the offset changes. Playback itself
  // does not come through here, so a video tick cannot seek the video.
  useEffect(() => {
    if (linkPaused) return;
    const cursor = cursorStore.get();
    if (cursor == null) return;
    seekVideoRef.current(cursor);
  }, [offsetSec, linkPaused, cursorStore, seekVideoRef]);

  const publishFromVideo = () => {
    if (seekingFromChartRef.current || linkPaused || aligning) return;
    const video = videoRef.current;
    if (!video) return;
    cursorStore.set(sessionTimeForVideo(video.currentTime, offsetSec, sessionDurationSec));
  };

  const commitStart = () => {
    // The shown text is rounded, so re-reading it unchanged would drop sub-second nudges.
    if (startDraft === savedStart) return;
    const next = parseStartDraft(startDraft, logStartMs);
    if (next == null) {
      setStartDraft(savedStart);
      return;
    }
    onOffsetChange(next);
  };

  // Nudges move the time at video 0:00 later or earlier, matching the box next to them.
  const shiftStart = (deltaSec: number) => onOffsetChange(offsetSec - deltaSec);

  // Tallest the video can get while the chart below keeps MIN_CHART_HEIGHT.
  const maxVideoHeight = () => {
    const root = rootRef.current;
    const video = videoRef.current;
    const column = root?.parentElement;
    if (!root || !video || !column) return VIDEO_HEIGHT.max;
    const rest = root.offsetHeight - video.offsetHeight;
    return column.clientHeight - rest - MIN_CHART_HEIGHT;
  };

  // The system picker returns a handle the browser lets us keep across a
  // reload. The plain file input is the fallback where that API is missing.
  const openPicker = () => {
    if (!canKeepVideoHandles()) {
      fileInputRef.current?.click();
      return;
    }
    pickVideoWithHandle()
      .then((picked) => {
        if (picked) onAttach(picked.file, picked.handle);
      })
      .catch((err) => {
        console.error('Video picker failed, using the file input:', err);
        fileInputRef.current?.click();
      });
  };

  const toggleAlign = () => {
    if (aligning) {
      setAligning(false);
      return;
    }
    videoRef.current?.pause();
    setAligning(true);
  };

  return (
    <div
      ref={rootRef}
      className={`border-b border-border bg-card/40 ${fill ? 'flex-1 min-h-0 flex flex-col' : 'flex-shrink-0'}`}
    >
      <div className="flex items-center gap-2 px-3 h-8">
        <button
          type="button"
          onClick={() => setExpanded((open) => !open)}
          className="flex items-center gap-1.5 text-xs font-medium text-foreground/80 hover:text-foreground"
          aria-expanded={expanded}
        >
          {expanded ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
          <Video className="w-3.5 h-3.5 text-primary-text" />
          Video
        </button>
        <span className="text-xs text-muted-foreground truncate flex-1" title={videoPath ?? undefined}>
          {fileLabel(videoName, videoPath, objectUrl)}
        </span>
        {src && (
          <button
            type="button"
            onClick={() => setOverlayOn(!overlayOn)}
            aria-pressed={overlayOn}
            title="Show the open channels on the video"
            className={`text-xs ${overlayOn ? 'text-primary-text' : 'text-foreground/80 hover:text-foreground'}`}
          >
            Overlay
          </button>
        )}
        {src && overlayOn && (
          <OverlaySettingsMenu channels={overlayChannels} overlay={overlay} source={overlaySource} />
        )}
        {canArrange && (
          <button
            type="button"
            onClick={() => setIsArranging(!isArranging)}
            aria-pressed={isArranging}
            title="Drag and resize the items on the video"
            className={`text-xs ${isArranging ? 'text-primary-text font-medium' : 'text-foreground/80 hover:text-foreground'}`}
          >
            {isArranging ? 'Done' : 'Arrange'}
          </button>
        )}
        {isArranging && (
          <button
            type="button"
            onClick={overlayLayout.resetLayouts}
            className="text-xs text-muted-foreground hover:text-foreground"
          >
            Reset layout
          </button>
        )}
        <button
          type="button"
          onClick={openPicker}
          className="text-xs text-foreground/80 hover:text-foreground"
        >
          Attach
        </button>
        {(src || videoName) && (
          <button
            type="button"
            onClick={onRemove}
            className="text-xs text-muted-foreground hover:text-red-500"
          >
            Remove
          </button>
        )}
        <input
          ref={fileInputRef}
          type="file"
          accept=".mp4,.m4v,.mov,.webm,.mkv,video/*"
          className="hidden"
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = '';
            if (file) onAttach(file);
          }}
        />
      </div>

      {expanded && (
        <div className={`px-3 pb-2 space-y-2 ${fill ? 'flex-1 min-h-0 flex flex-col' : ''}`}>
          {!src && !videoName && (
            <p className="text-xs text-muted-foreground">Attach a video to line it up with this log.</p>
          )}
          {!src && videoName && needsReconnect && (
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => { void onReconnect?.(); }}
                className="h-7 px-2 rounded-md text-xs font-medium bg-primary/15 text-primary-text hover:bg-primary/25"
              >
                Reconnect video
              </button>
              <span className="text-xs text-muted-foreground">The browser asks once before reopening {videoName}.</span>
            </div>
          )}
          {!src && videoName && !needsReconnect && (
            <p className="text-xs text-muted-foreground">
              Attach {videoName} again to play it. The sync offset is kept.
            </p>
          )}
          {src && (
            <div className={`relative ${fill ? 'flex-1 min-h-0' : ''}`}>
              <video
                ref={videoRef}
                src={src}
                controls
                playsInline
                style={fill ? undefined : { height: videoHeight }}
                className={`w-full object-contain bg-black rounded ${fill ? 'h-full' : ''}`}
                onLoadedMetadata={() => {
                  seekingFromChartRef.current = false;
                  if (linkPaused) return;
                  const cursor = cursorStore.get();
                  if (cursor != null) seekVideoRef.current(cursor);
                }}
                onTimeUpdate={publishFromVideo}
                onSeeked={() => {
                  if (seekingFromChartRef.current) {
                    seekingFromChartRef.current = false;
                    return;
                  }
                  publishFromVideo();
                }}
                onError={() => setMissing(true)}
              />
              {overlayOn && hasOverlayContent && (
                <VideoTelemetryOverlay
                  videoRef={videoRef}
                  channels={shownOverlay}
                  items={overlayItems}
                  layouts={overlayLayout.layouts}
                  isArranging={isArranging}
                  onLayoutChange={overlayLayout.setLayout}
                  offsetSec={offsetSec}
                  sessionDurationSec={sessionDurationSec}
                />
              )}
            </div>
          )}
          {isArranging && (
            <p className="text-xs text-primary-text" role="status">
              Drag items on the video to move them, and drag a corner to resize. Press Done when finished.
            </p>
          )}
          {src && overlayOn && !hasOverlayContent && (
            <p className="text-xs text-muted-foreground">
              Open channels or add items from the overlay settings (the sliders icon) to show them on the video.
            </p>
          )}
          {src && !fill && (
            <HeightResizeHandle
              targetRef={videoRef}
              height={videoHeight}
              bounds={VIDEO_HEIGHT}
              maxForLayout={maxVideoHeight}
              onCommit={commitHeight}
              label="Resize video"
            />
          )}
          {missing && (
            <p className="text-xs text-red-500 dark:text-red-400">
              Video file not found. The sync offset is kept — attach it again.
            </p>
          )}
          {linkPaused && src && (
            <p className="text-xs text-muted-foreground">Video sync is paused while comparing laps.</p>
          )}
          {src && (
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={toggleAlign}
                disabled={linkPaused}
                aria-pressed={aligning}
                className={`h-7 px-2 rounded-md text-xs font-medium disabled:opacity-50 ${
                  aligning
                    ? 'bg-primary text-primary-foreground'
                    : 'bg-primary/15 text-primary-text hover:bg-primary/25'
                }`}
              >
                {aligning ? 'Cancel align' : 'Align this frame'}
              </button>
              <Nudge label="-1 s" onClick={() => shiftStart(-1)} />
              <Nudge label="-0.1 s" onClick={() => shiftStart(-0.1)} />
              <Nudge label="-1 frame" onClick={() => shiftStart(-frameSec)} />
              <label
                className="flex items-center gap-1 text-xs text-muted-foreground"
                title={logStartMs == null
                  ? "Where in the log the video's first frame is. Type 3:00 or 180. Negative if the camera started first."
                  : "Real time of the video's first frame, as read off the video or the camera. Type 6:03:04 or 6:03:04 PM."}
              >
                {logStartMs == null ? 'Video 0:00 is log' : 'Video 0:00 is at'}
                <input
                  aria-label={logStartMs == null ? 'Log time at video start' : 'Clock time at video start'}
                  value={startDraft}
                  onChange={(e) => setStartDraft(e.target.value)}
                  onBlur={commitStart}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') commitStart();
                  }}
                  className={`${logStartMs == null ? 'w-20' : 'w-28'} h-7 px-1.5 rounded-md bg-background border border-border text-foreground tabular`}
                />
              </label>
              <Nudge label="+1 frame" onClick={() => shiftStart(frameSec)} />
              <Nudge label="+0.1 s" onClick={() => shiftStart(0.1)} />
              <Nudge label="+1 s" onClick={() => shiftStart(1)} />
              <span className="text-xs text-muted-foreground tabular">
                {frameRateLabel(frameRateSource, framesPerSecond, frameSec)}
              </span>
            </div>
          )}
          {aligning && (
            <p className="text-xs text-primary-text" role="status">
              Click the point on the graph where this frame happens. You can still scrub the video to pick a better frame. Esc cancels.
            </p>
          )}
        </div>
      )}
    </div>
  );
}

function formatFps(fps: number): string {
  const rounded = Math.round(fps * 100) / 100;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(2);
}

function frameRateLabel(
  source: 'pending' | 'file' | 'fallback',
  framesPerSecond: number,
  frameSec: number,
): string {
  if (source === 'pending') return 'Checking frame rate…';
  const step = `1 frame = ${Math.round(frameSec * 1000)} ms`;
  const rate = `${formatFps(framesPerSecond)} fps · ${step}`;
  return source === 'file' ? `From file · ${rate}` : rate;
}

function Nudge({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="h-7 px-1.5 rounded-md text-xs text-foreground/80 hover:bg-muted tabular"
    >
      {label}
    </button>
  );
}
