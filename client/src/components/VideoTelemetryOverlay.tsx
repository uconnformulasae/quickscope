import { useEffect, useMemo, useRef, type CSSProperties, type RefObject } from 'react';
import { toneColor, toneFor, type ShownOverlayChannel } from '../lib/overlaySettings';
import { CHANNEL_WIDGET_SHAPE, defaultLayouts, widgetKey, type OverlayLayouts, type WidgetLayout } from '../lib/overlayLayout';
import { peakUpTo, prefixMax } from '../lib/overlaySeries';
import { formatOverlayValue, isInsideLog, overlaySessionTime, overlayValue } from '../lib/videoOverlay';
import { channelPainter, isCanvasStyle } from './overlay/channelPainters';
import { OverlayCanvas } from './overlay/OverlayCanvas';
import { prepareCanvas, type Painter } from './overlay/paintKit';
import { drawRing, OverlayRing } from './OverlayRing';
import { OverlayWidget } from './OverlayWidget';

const NO_LAYOUTS: OverlayLayouts = {};
const NO_ITEMS: CanvasItem[] = [];

// Text items scale with the video: height and font follow the item's size.
const PILL_STYLE: CSSProperties = {
  height: 'calc(var(--overlay-size) * 100cqh)',
  fontSize: 'calc(var(--overlay-size) * 55cqh)',
};
const PILL_CLASS = 'flex items-center gap-[0.4em] whitespace-nowrap rounded-md bg-black/60 px-[0.5em] text-white shadow-lg backdrop-blur-sm';

/** An added item, ready to draw. */
export interface CanvasItem {
  key: string;
  label: string;
  /** Width over height. */
  aspect: number;
  /** Default height as a fraction of the video height. */
  size: number;
  paint: Painter;
}

interface VideoTelemetryOverlayProps {
  videoRef: RefObject<HTMLVideoElement | null>;
  channels: ShownOverlayChannel[];
  /** Added items drawn on canvases (G-G diagram, track map…). */
  items?: CanvasItem[];
  /** Saved positions by item key. Items not in here use their default spot. */
  layouts?: OverlayLayouts;
  isArranging?: boolean;
  onLayoutChange?: (key: string, layout: WidgetLayout) => void;
  offsetSec: number;
  sessionDurationSec: number;
}

/**
 * Live readouts drawn on top of the video.
 *
 * Everything is written straight into the DOM or a canvas on every presented
 * frame. A React update per frame would re-render the panel 30–60 times a second.
 */
export function VideoTelemetryOverlay({
  videoRef, channels, items = NO_ITEMS, layouts = NO_LAYOUTS, isArranging = false, onLayoutChange, offsetSec, sessionDurationSec,
}: VideoTelemetryOverlayProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const valueRefs = useRef(new Map<number, HTMLSpanElement>());
  const ringValueRefs = useRef(new Map<number, SVGTextElement>());
  const fillRefs = useRef(new Map<number, SVGPathElement>());
  const peakRefs = useRef(new Map<number, SVGPathElement>());
  const canvasRefs = useRef(new Map<string, HTMLCanvasElement>());
  // A painter that throws is reported once, not 60 times a second.
  const failedPainters = useRef(new Set<string>());

  const itemShapes = useMemo(() => items.map(({ key, aspect, size }) => ({ key, aspect, size })), [items]);
  const defaults = useMemo(() => defaultLayouts(channels, itemShapes), [channels, itemShapes]);
  const layoutFor = (key: string): WidgetLayout => layouts[key] ?? defaults[key];
  const commit = (key: string) => (layout: WidgetLayout) => onLayoutChange?.(key, layout);

  const painters = useMemo(() => {
    const byKey = new Map<string, Painter>();
    for (const channel of channels) {
      if (isCanvasStyle(channel.style)) byKey.set(widgetKey(channel), channelPainter({ ...channel, style: channel.style }));
    }
    for (const item of items) byKey.set(item.key, item.paint);
    return byKey;
  }, [channels, items]);

  const ringPeaks = useMemo(() => new Map(
    channels.filter((c) => c.style === 'ring' && c.showPeak).map((c) => [c.id, prefixMax(c.samples)]),
  ), [channels]);

  const keep = <K, T extends Element>(refs: Map<K, T>, key: K) => (el: T | null) => {
    if (el) refs.set(key, el);
    else refs.delete(key);
  };

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;

    const draw = () => {
      const sessionSec = overlaySessionTime(video.currentTime, offsetSec);
      const isInside = isInsideLog(sessionSec, sessionDurationSec);
      const tMs = sessionSec * 1000;
      for (const channel of channels) {
        if (channel.style !== 'number' && channel.style !== 'ring') continue;
        const value = overlayValue(channel, sessionSec, sessionDurationSec);
        const text = formatOverlayValue(value);
        const tone = toneFor(value, channel.warn, channel.crit);
        if (channel.style === 'ring') {
          const fill = fillRefs.current.get(channel.id);
          const ringText = ringValueRefs.current.get(channel.id);
          const peaks = ringPeaks.get(channel.id);
          if (!fill || !ringText) continue;
          drawRing({ fill, text: ringText, peak: peakRefs.current.get(channel.id) }, {
            value, valueText: text, min: channel.min, max: channel.max,
            color: toneColor(tone, channel.color),
            textColor: toneColor(tone, '#ffffff'),
            peak: peaks && isInside ? peakUpTo(channel.samples, peaks, tMs) : null,
          });
          continue;
        }
        const valueEl = valueRefs.current.get(channel.id);
        if (!valueEl) continue;
        valueEl.textContent = text;
        valueEl.style.color = tone === 'normal' ? '' : toneColor(tone, '');
      }
      for (const [key, paint] of painters) {
        const canvas = canvasRefs.current.get(key);
        const prepared = canvas ? prepareCanvas(canvas) : null;
        if (!prepared) continue;
        try {
          paint(prepared.ctx, prepared.width, prepared.height, tMs, isInside);
        } catch (err) {
          if (!failedPainters.current.has(key)) {
            failedPainters.current.add(key);
            console.error(`Overlay item ${key} failed to draw:`, err);
          }
        }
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
    // Canvases go blank when the player resizes while paused.
    const resizeObserver = typeof ResizeObserver === 'function' ? new ResizeObserver(() => draw()) : null;
    if (rootRef.current) resizeObserver?.observe(rootRef.current);
    draw();

    return () => {
      for (const name of events) video.removeEventListener(name, draw);
      video.removeEventListener('play', startAnimation);
      resizeObserver?.disconnect();
      if (frameHandle != null) video.cancelVideoFrameCallback(frameHandle);
      if (animationHandle != null) cancelAnimationFrame(animationHandle);
    };
  }, [videoRef, channels, painters, ringPeaks, offsetSec, sessionDurationSec, layouts]);

  return (
    <div
      ref={rootRef}
      className="pointer-events-none absolute inset-0 overflow-hidden"
      // Lets items size themselves off the video height (cqh units).
      style={{ containerType: 'size' }}
      data-testid="video-telemetry-overlay"
    >
      {channels.map((channel) => {
        const key = widgetKey(channel);
        return (
          <OverlayWidget
            key={key}
            layout={layoutFor(key)}
            isArranging={isArranging}
            label={channel.label}
            onCommit={commit(key)}
          >
            {channel.style === 'ring' ? (
              <OverlayRing
                label={channel.label}
                unit={channel.unit}
                color={channel.color}
                fillRef={keep(fillRefs.current, channel.id)}
                valueRef={keep(ringValueRefs.current, channel.id)}
                peakRef={channel.showPeak ? keep(peakRefs.current, channel.id) : undefined}
              />
            ) : isCanvasStyle(channel.style) ? (
              <OverlayCanvas
                label={`${channel.label} ${channel.style}`}
                aspect={CHANNEL_WIDGET_SHAPE[channel.style].aspect}
                canvasRef={keep(canvasRefs.current, key)}
              />
            ) : (
              <div className={PILL_CLASS} style={PILL_STYLE}>
                <span className="text-white/80">{channel.label}</span>
                <span ref={keep(valueRefs.current, channel.id)} aria-label={`${channel.label} value`} className="font-semibold tabular" />
                {channel.unit && <span className="text-white/70">{channel.unit}</span>}
              </div>
            )}
          </OverlayWidget>
        );
      })}
      {items.map((item) => (
        <OverlayWidget
          key={item.key}
          layout={layoutFor(item.key)}
          isArranging={isArranging}
          label={item.label}
          onCommit={commit(item.key)}
        >
          <OverlayCanvas label={item.label} aspect={item.aspect} canvasRef={keep(canvasRefs.current, item.key)} />
        </OverlayWidget>
      ))}
    </div>
  );
}
