import { useEffect, useRef, type RefObject } from 'react';
import { formatChartCursorTime } from '../lib/time-format';
import {
  isInsideLog, overlaySessionTime, overlayValueText, type OverlayChannel,
} from '../lib/videoOverlay';

interface VideoTelemetryOverlayProps {
  videoRef: RefObject<HTMLVideoElement | null>;
  channels: OverlayChannel[];
  offsetSec: number;
  sessionDurationSec: number;
  /** Wall clock at log start, so the overlay shows the real time of each frame. */
  logStartMs: number | null;
}

/**
 * Live readouts drawn on top of the video.
 *
 * Text is written straight into the DOM on every presented frame. A React
 * update per frame would re-render the panel 30–60 times a second.
 */
export function VideoTelemetryOverlay({
  videoRef, channels, offsetSec, sessionDurationSec, logStartMs,
}: VideoTelemetryOverlayProps) {
  const clockRef = useRef<HTMLDivElement>(null);
  const valueRefs = useRef(new Map<number, HTMLSpanElement>());

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;

    const draw = () => {
      const sessionSec = overlaySessionTime(video.currentTime, offsetSec);
      const inside = isInsideLog(sessionSec, sessionDurationSec);
      if (clockRef.current) {
        clockRef.current.textContent = inside
          ? formatChartCursorTime(sessionSec, logStartMs)
          : 'Outside the log';
      }
      for (const channel of channels) {
        const el = valueRefs.current.get(channel.id);
        if (el) el.textContent = overlayValueText(channel, sessionSec, sessionDurationSec);
      }
    };

    // Per-frame updates where the browser supports them; otherwise animation
    // frames while playing. Seeks and pauses redraw through the events below.
    let frameHandle: number | null = null;
    let animationHandle: number | null = null;
    // Missing in Firefox and jsdom even though the DOM types declare it.
    const usesFrameCallback = typeof video.requestVideoFrameCallback === 'function';
    const onFrame = () => {
      draw();
      frameHandle = video.requestVideoFrameCallback(onFrame);
    };
    const onAnimation = () => {
      draw();
      animationHandle = video.paused ? null : requestAnimationFrame(onAnimation);
    };
    const startAnimation = () => {
      if (!usesFrameCallback && animationHandle == null) animationHandle = requestAnimationFrame(onAnimation);
    };
    if (usesFrameCallback) frameHandle = video.requestVideoFrameCallback(onFrame);

    const events = ['seeked', 'loadedmetadata', 'timeupdate', 'pause'] as const;
    for (const name of events) video.addEventListener(name, draw);
    video.addEventListener('play', startAnimation);
    if (!video.paused) startAnimation();
    draw();

    return () => {
      for (const name of events) video.removeEventListener(name, draw);
      video.removeEventListener('play', startAnimation);
      if (frameHandle != null) video.cancelVideoFrameCallback(frameHandle);
      if (animationHandle != null) cancelAnimationFrame(animationHandle);
    };
  }, [videoRef, channels, offsetSec, sessionDurationSec, logStartMs]);

  return (
    <div
      className="pointer-events-none absolute left-2 top-2 rounded-md bg-black/60 px-2 py-1.5 text-white shadow-lg backdrop-blur-sm"
      data-testid="video-telemetry-overlay"
    >
      <div ref={clockRef} className="text-[11px] tabular text-white/80" />
      {channels.map((channel) => (
        <div key={channel.id} className="flex items-baseline gap-2 text-xs leading-5">
          <span className="inline-block h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: channel.color }} />
          <span className="truncate text-white/80">{channel.label}</span>
          <span
            ref={(el) => {
              if (el) valueRefs.current.set(channel.id, el);
              else valueRefs.current.delete(channel.id);
            }}
            aria-label={`${channel.label} value`}
            className="ml-auto pl-2 font-semibold tabular"
          />
          {channel.unit && <span className="text-white/70">{channel.unit}</span>}
        </div>
      ))}
    </div>
  );
}
