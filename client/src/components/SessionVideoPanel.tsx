import { useEffect, useRef, useState, type MutableRefObject } from 'react';
import { ChevronDown, ChevronRight, Video } from 'lucide-react';
import type { CursorStore } from '../lib/cursorStore';
import { sessionVideoUrl } from '../lib/api';
import { frameRateFromFile, frameRateFromUrl } from '../lib/video-frame-rate';
import {
  alignOffsetSec, DEFAULT_FRAME_RATE, FRAME_RATES, frameStepSec, sessionTimeForVideo, videoTimeForSession,
} from '../lib/video-sync';

interface SessionVideoPanelProps {
  sessionId: string | null;
  sessionDurationSec: number;
  cursorStore: CursorStore;
  videoPath: string | null;
  objectUrl: string | null;
  offsetSec: number;
  /** Lap compare uses a different clock, so playback stays unlinked. */
  linkPaused: boolean;
  seekVideoRef: MutableRefObject<(sessionTimeSec: number) => void>;
  /** The picked file, when it is still in memory. Used to read the frame rate without a download. */
  sourceFile?: File | null;
  onAttach: (file: File) => void;
  onOffsetChange: (offsetSec: number) => void;
  onRemove: () => void;
}

function formatOffset(seconds: number): string {
  return String(Math.round(seconds * 1000) / 1000);
}

function fileLabel(videoPath: string | null, objectUrl: string | null): string {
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
  objectUrl,
  offsetSec,
  linkPaused,
  seekVideoRef,
  sourceFile = null,
  onAttach,
  onOffsetChange,
  onRemove,
}: SessionVideoPanelProps) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  // True while a chart click is seeking the video, so that seek doesn't move the cursor again.
  const seekingFromChartRef = useRef(false);
  const [expanded, setExpanded] = useState(true);
  const [missing, setMissing] = useState(false);
  const [offsetDraft, setOffsetDraft] = useState(formatOffset(offsetSec));
  const [alignHint, setAlignHint] = useState<string | null>(null);
  const [framesPerSecond, setFramesPerSecond] = useState<number>(DEFAULT_FRAME_RATE);
  const [frameRateSource, setFrameRateSource] = useState<'pending' | 'file' | 'manual'>('pending');
  const frameRatePickedRef = useRef(false);
  const frameSec = frameStepSec(framesPerSecond);
  const frameRateChoices = FRAME_RATES.some((rate) => Math.abs(rate - framesPerSecond) < 0.001)
    ? [...FRAME_RATES]
    : [...FRAME_RATES, framesPerSecond];

  const src = objectUrl ?? (videoPath && sessionId ? sessionVideoUrl(sessionId) : null);

  useEffect(() => {
    setOffsetDraft(formatOffset(offsetSec));
  }, [offsetSec]);

  useEffect(() => {
    setMissing(false);
  }, [src]);

  // The file's sample timing is the frame step. A manual pick still overrides it.
  useEffect(() => {
    if (!sourceFile && !src) {
      setFramesPerSecond(DEFAULT_FRAME_RATE);
      setFrameRateSource('manual');
      return;
    }
    frameRatePickedRef.current = false;
    setFrameRateSource('pending');
    let cancelled = false;
    const detected = sourceFile ? frameRateFromFile(sourceFile) : frameRateFromUrl(src!);
    void detected.then((fps) => {
      if (cancelled || frameRatePickedRef.current) return;
      if (fps == null) {
        setFramesPerSecond(DEFAULT_FRAME_RATE);
        setFrameRateSource('manual');
        return;
      }
      setFramesPerSecond(fps);
      setFrameRateSource('file');
    }).catch(() => {
      if (!cancelled && !frameRatePickedRef.current) setFrameRateSource('manual');
    });
    return () => { cancelled = true; };
  }, [src, sourceFile]);

  useEffect(() => {
    seekVideoRef.current = (sessionTimeSec: number) => {
      const video = videoRef.current;
      if (!video) return;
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
  }, [seekVideoRef, offsetSec]);

  // Keep the frame on the cursor when the offset changes. Playback itself
  // does not come through here, so a video tick cannot seek the video.
  useEffect(() => {
    if (linkPaused) return;
    const cursor = cursorStore.get();
    if (cursor == null) return;
    seekVideoRef.current(cursor);
  }, [offsetSec, linkPaused, cursorStore, seekVideoRef]);

  const publishFromVideo = () => {
    if (seekingFromChartRef.current || linkPaused) return;
    const video = videoRef.current;
    if (!video) return;
    cursorStore.set(sessionTimeForVideo(video.currentTime, offsetSec, sessionDurationSec));
  };

  const commitOffset = () => {
    const value = Number(offsetDraft);
    if (!Number.isFinite(value)) {
      setOffsetDraft(formatOffset(offsetSec));
      return;
    }
    onOffsetChange(value);
  };

  const align = () => {
    const video = videoRef.current;
    const cursor = cursorStore.get();
    if (!video || cursor == null) {
      setAlignHint('Click the chart at the matching moment first.');
      return;
    }
    setAlignHint(null);
    onOffsetChange(alignOffsetSec(video.currentTime, cursor));
  };

  return (
    <div className="border-b border-border bg-card/40 flex-shrink-0">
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
          {fileLabel(videoPath, objectUrl)}
        </span>
        <button
          type="button"
          onClick={() => fileInputRef.current?.click()}
          className="text-xs text-foreground/80 hover:text-foreground"
        >
          Attach
        </button>
        {src && (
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
        <div className="px-3 pb-2 space-y-2">
          {!src && (
            <p className="text-xs text-muted-foreground">Attach a video to line it up with this log.</p>
          )}
          {src && (
            <video
              ref={videoRef}
              src={src}
              controls
              playsInline
              className="w-full max-h-56 bg-black rounded"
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
                onClick={align}
                className="h-7 px-2 rounded-md text-xs font-medium bg-primary/15 text-primary-text hover:bg-primary/25"
              >
                Align this frame
              </button>
              <Nudge label="-1 s" onClick={() => onOffsetChange(offsetSec - 1)} />
              <Nudge label="-0.1 s" onClick={() => onOffsetChange(offsetSec - 0.1)} />
              <Nudge label="-1 frame" onClick={() => onOffsetChange(offsetSec - frameSec)} />
              <label className="flex items-center gap-1 text-xs text-muted-foreground">
                Offset
                <input
                  aria-label="Video offset in seconds"
                  value={offsetDraft}
                  onChange={(e) => setOffsetDraft(e.target.value)}
                  onBlur={commitOffset}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') commitOffset();
                  }}
                  className="w-20 h-7 px-1.5 rounded-md bg-background border border-border text-foreground tabular"
                />
                s
              </label>
              <Nudge label="+1 frame" onClick={() => onOffsetChange(offsetSec + frameSec)} />
              <Nudge label="+0.1 s" onClick={() => onOffsetChange(offsetSec + 0.1)} />
              <Nudge label="+1 s" onClick={() => onOffsetChange(offsetSec + 1)} />
              <label className="flex items-center gap-1 text-xs text-muted-foreground">
                <select
                  aria-label="Frames per second"
                  value={String(framesPerSecond)}
                  onChange={(e) => {
                    frameRatePickedRef.current = true;
                    setFrameRateSource('manual');
                    setFramesPerSecond(Number(e.target.value));
                  }}
                  className="h-7 px-1 rounded-md bg-background border border-border text-foreground"
                >
                  {frameRateChoices.map((rate) => (
                    <option key={rate} value={String(rate)}>{formatFps(rate)} fps</option>
                  ))}
                </select>
                {frameRateSource === 'pending' ? 'Checking frame rate…' : frameRateSource === 'file' ? 'From file · ' : ''}
                {frameRateSource !== 'pending' && `1 frame = ${Math.round(frameSec * 1000)} ms`}
              </label>
            </div>
          )}
          {alignHint && <p className="text-xs text-muted-foreground">{alignHint}</p>}
        </div>
      )}
    </div>
  );
}

function formatFps(fps: number): string {
  const rounded = Math.round(fps * 100) / 100;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(2);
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
