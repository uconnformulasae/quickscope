import { useEffect, useRef, useState, useCallback, useMemo } from 'react';
import { formatChartElapsed } from '../lib/time-format';
import type { ChannelSample } from '../lib/xrk-parser';
import { RotateCcw, ImageDown, X } from 'lucide-react';
import {
  type TelemetryChartProps, type StripLayout, type DrawContext, type ChartFrameCache, type ChartChannel,
  LEFT_MARGIN, RIGHT_MARGIN, BOTTOM_AXIS_HEIGHT, MIN_STRIP_HEIGHT, AXIS_WIDTH,
  clamp, clampWindow, zoomWindow, niceAxisTicks, getChartColors, toDarkChartColor,
} from '../lib/chart-utils';
import { computeOverlayYRanges, drawStrips, drawOverlayLegend, drawCompareLegend, drawXAxis, overlayLegendHeight } from '../lib/chart-draw';
import { computeDelta, drawCursors, hitTestCursor } from '../lib/chart-cursors';
import { DeltaReadout } from './DeltaReadout';
import type { ChartExportSpec } from '../lib/chart-export';
import { ImageExportDialog } from './ImageExportDialog';
import { Presence } from '../lib/motion';
import { usePreferences } from '../lib/usePreferences';
import { convertibleUnits, overrideUnitOptions, resolveDisplayUnit } from '../lib/units';
import { ChartUnitMenu } from './ChartUnitMenu';
import { useDisplaySamples } from '../lib/useDisplaySamples';
import { resolveChannel, resolveSamples } from '../lib/resolve-channel';
import { buildLapWindows, selectedWindows, shiftToLap, lapColor } from '../lib/lap-compare';
import { formatLapTime } from '../lib/xrk-parser';
import { createValueStore, useStoreValue, type ValueStore } from '../lib/cursorStore';

/** Grab distance (px) for dragging a delta cursor. */
const CURSOR_HIT_PX = 6;
const VIEW_RANGE_DEBOUNCE_MS = 100;

interface DeltaCursors { a: number; b: number }

/** Replace the canvas with the cached layer, copied device pixel for device
 *  pixel: at a fractional devicePixelRatio a scaled drawImage would resample. */
function blitLayer(ctx: CanvasRenderingContext2D, layer: HTMLCanvasElement) {
  const t = ctx.getTransform();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, layer.width, layer.height);
  ctx.drawImage(layer, 0, 0);
  ctx.setTransform(t);
}

/** The cached non-cursor half of a frame, with the layout the cursors need to
 *  sit on top of it. `key` holds every input it was drawn from. */
interface StaticLayer {
  canvas: HTMLCanvasElement;
  key: string;
  strips: StripLayout[];
  sharedYRanges: Map<string, [number, number]>;
  axisY: number;
}

/** The docked Δ readout. It subscribes to the cursor pair itself, so dragging
 *  a cursor re-renders this panel and nothing else. */
function DeltaPanel({ store, channels, channelDataMap, onClose }: {
  store: ValueStore<DeltaCursors | null>;
  channels: Parameters<typeof computeDelta>[0];
  channelDataMap: Parameters<typeof computeDelta>[1];
  onClose: () => void;
}) {
  const cursors = useStoreValue(store);
  if (!cursors) return null;
  const { deltaT, rows } = computeDelta(channels, channelDataMap, cursors.a, cursors.b);
  return <DeltaReadout deltaT={deltaT} rows={rows} onClose={onClose} />;
}

export function TelemetryChart({
  session,
  activeChannels,
  viewRange,
  onViewRangeChange,
  derivedChannels,
  derivedSamplesMap,
  cursorStore,
  onCursorTimeChange,
  chartMode = 'separate',
  fileName = null,
  selectedLaps,
  onClearLapSelection,
}: TelemetryChartProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const { prefs, update: updatePrefs } = usePreferences();
  const fontScale = prefs.uiScale;
  const display = useDisplaySamples();
  const containerRef = useRef<HTMLDivElement>(null);
  const toolbarRef = useRef<HTMLDivElement>(null);
  const [deltaMode, setDeltaMode] = useState(false);
  // Placed delta cursors (seconds), for the Δ readout. Not React state: they
  // change on every mouse move while a cursor is dragged.
  const deltaStore = useMemo(() => createValueStore<DeltaCursors | null>(null), []);
  const [imageExportSpec, setImageExportSpec] = useState<ChartExportSpec | null>(null);
  // Unit menu opened from a strip label: the channel and where to put it (canvas px).
  const [unitMenu, setUnitMenu] = useState<{ channelId: number; x: number; y: number } | null>(null);

  const cursorEmitTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const xRangeRef = useRef<[number, number] | null>(null); // seconds
  const cursorXRef = useRef<number | null>(null); // seconds (placed cursor A)
  const clickedXRef = useRef<number | null>(null); // seconds (last click-placed cursor, survives mouse leave)
  const cursor2XRef = useRef<number | null>(null); // seconds (placed cursor B, delta mode)
  const hoverXRef = useRef<number | null>(null); // seconds (live mouse position, always tracks)
  const isDraggingRef = useRef(false);
  const dragCursorRef = useRef<'A' | 'B' | null>(null); // delta cursor being dragged
  const dragStartRef = useRef<{ mouseX: number; xRange: [number, number] } | null>(null);
  const canvasSizeRef = useRef({ w: 0, h: 0 });
  const rafIdRef = useRef<number>(0);
  const needsDrawRef = useRef(true);
  const deltaModeRef = useRef(false);
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Frames are only scheduled while there is something to draw, so a static
  // chart costs nothing. A draw that is still easing its Y-range sets
  // needsDrawRef again, which keeps frames coming until it settles.
  const drawRef = useRef<() => void>(() => {});
  const frame = useCallback(() => {
    rafIdRef.current = 0;
    if (!needsDrawRef.current) return;
    needsDrawRef.current = false;
    drawRef.current();
    if (needsDrawRef.current) rafIdRef.current = requestAnimationFrame(frame);
  }, []);
  const requestDraw = useCallback(() => {
    needsDrawRef.current = true;
    if (!rafIdRef.current) rafIdRef.current = requestAnimationFrame(frame);
  }, [frame]);

  // Traces, y-ranges and min/max per series, reused while the zoom is unchanged.
  const frameCache = useRef<ChartFrameCache>(new WeakMap());
  // Everything except the cursors, kept on its own canvas and blitted back.
  // Moving the mouse changes only the cursors, so those frames skip the strips
  // entirely -- stroking the traces is what costs, not working them out.
  const staticLayer = useRef<StaticLayer | null>(null);
  // Kept across invalidations so a rebuild reuses the backing store.
  const layerCanvas = useRef<HTMLCanvasElement | null>(null);
  const lastKeyRef = useRef('');
  const lastEasedRef = useRef(false);
  // Smoothed Y-ranges: lerp toward target to avoid jumps. Key is channelId or "overlay:units".
  const smoothedYRanges = useRef<Map<string, [number, number]>>(new Map());

  const touchStartRef = useRef<{ x: number; y: number; t: number; xRange: [number, number] } | null>(null);
  const pinchStartRef = useRef<{ distance: number; xRange: [number, number]; centerX: number } | null>(null);

  // Lap compare mode: 2+ selected laps, x = lap-relative time.
  const lapWindows = useMemo(() => buildLapWindows(session.lapMarkers), [session.lapMarkers]);
  const compareLaps = useMemo(() => {
    const sel = selectedWindows(lapWindows, selectedLaps ?? []);
    return sel.length >= 2 ? sel : null;
  }, [lapWindows, selectedLaps]);
  const compareRef = useRef(false);
  compareRef.current = compareLaps !== null;

  // Timeline length in seconds: the session, or the longest compared lap.
  const sessionDuration = compareLaps
    ? Math.max(...compareLaps.map(l => l.durationMs)) / 1000
    : session.durationMs / 1000;

  const baseChannelDataMap = useMemo(() => {
    const map = new Map<number, ChartChannel>();
    for (const ac of activeChannels) {
      const chan = resolveChannel(ac.channelId, session, derivedChannels);
      if (!chan) continue;
      const d = display(ac.channelId, chan.shortName, chan.units, resolveSamples(ac.channelId, session, derivedSamplesMap));
      map.set(ac.channelId, {
        def: { shortName: chan.shortName, units: d.unit, color: ac.color },
        allSamples: d.samples,
      });
    }
    return map;
  }, [activeChannels, session, derivedChannels, derivedSamplesMap, display]);

  // In compare mode each channel's samples become lap-relative series; the
  // first lap stands in as allSamples so cursors/min-max/delta work unchanged.
  const compareSeries = useMemo(() => {
    if (!compareLaps) return null;
    const series = new Map<number, ChannelSample[][]>();
    for (const [id, data] of baseChannelDataMap) {
      series.set(id, compareLaps.map(lap => shiftToLap(data.allSamples, lap)));
    }
    return series;
  }, [compareLaps, baseChannelDataMap]);

  const channelDataMap = useMemo(() => {
    if (!compareSeries) return baseChannelDataMap;
    const map = new Map(baseChannelDataMap);
    for (const [id, data] of baseChannelDataMap) {
      map.set(id, { ...data, allSamples: compareSeries.get(id)?.[0] ?? [] });
    }
    return map;
  }, [baseChannelDataMap, compareSeries]);

  // Overlay mode gives each unit its own y-axis, alternating left and right;
  // the axes set the plot margins.
  const overlayAxisLayout = useMemo(() => {
    if (chartMode !== 'overlay') return { unitAxes: new Map<string, { side: 'left' | 'right'; sideIndex: number }>(), axisCount: 0 };
    const seen: string[] = [];
    for (const ac of activeChannels) {
      const data = channelDataMap.get(ac.channelId);
      const units = data?.def.units || '';
      if (!seen.includes(units)) seen.push(units);
    }
    const unitAxes = new Map<string, { side: 'left' | 'right'; sideIndex: number }>();
    for (let i = 0; i < seen.length; i++) {
      const isLeft = i % 2 === 0;
      unitAxes.set(seen[i], { side: isLeft ? 'left' : 'right', sideIndex: Math.floor(i / 2) });
    }
    return { unitAxes, axisCount: seen.length };
  }, [chartMode, activeChannels, channelDataMap]);

  const { leftMargin, rightMargin } = useMemo(() => {
    if (chartMode !== 'overlay' || overlayAxisLayout.axisCount <= 1) {
      return { leftMargin: Math.round(LEFT_MARGIN * fontScale), rightMargin: RIGHT_MARGIN };
    }
    const n = overlayAxisLayout.axisCount;
    const leftCount = Math.ceil(n / 2);
    const rightCount = Math.floor(n / 2);
    return {
      leftMargin: Math.round(Math.max(LEFT_MARGIN, leftCount * AXIS_WIDTH) * fontScale),
      rightMargin: Math.round(Math.max(RIGHT_MARGIN, rightCount * AXIS_WIDTH) * fontScale),
    };
  }, [chartMode, overlayAxisLayout, fontScale]);

  // New channels or a new layout start without stale y-range lerp state.
  useEffect(() => {
    smoothedYRanges.current.clear();
  }, [channelDataMap, chartMode]);

  // The store is read by subscription, not as a prop, so a cursor move set
  // from elsewhere (jump to a lap, a cleared session) redraws the canvas
  // without re-rendering this component.
  useEffect(() => {
    if (!cursorStore) return;
    const applyExternalCursor = () => {
      const t = cursorStore.get();
      if (t === cursorXRef.current) return;
      cursorXRef.current = t;
      if (t === null) clickedXRef.current = null;
      requestDraw();
    };
    applyExternalCursor();
    return cursorStore.subscribe(applyExternalCursor);
  }, [cursorStore]);

  /** Mouse handlers must not call setState (it re-renders the chart on every
   *  move), so the pointer shape is written straight to the DOM. */
  const setCursorStyle = useCallback((style: string) => {
    const el = containerRef.current;
    if (el && el.style.cursor !== style) el.style.cursor = style;
  }, []);

  /** Publish the placed cursors: to the Δ store, and onto the canvas as
   *  data-cursor-a/b for tests and debugging — DOM only, no React state. */
  const syncCursorAttrs = useCallback(() => {
    const a = cursorXRef.current;
    const b = cursor2XRef.current;
    const prev = deltaStore.get();
    if (a === null || b === null) deltaStore.set(null);
    else if (!prev || prev.a !== a || prev.b !== b) deltaStore.set({ a, b });
    const c = canvasRef.current;
    if (!c) return;
    if (a === null) delete c.dataset.cursorA; else c.dataset.cursorA = a.toFixed(3);
    if (b === null) delete c.dataset.cursorB; else c.dataset.cursorB = b.toFixed(3);
  }, [deltaStore]);

  // Compare mode keeps its own lap-relative zoom; on entering/leaving it the
  // cursors reset and the x-range goes to the full lap / the session viewRange.
  const inCompare = compareLaps !== null;
  useEffect(() => {
    xRangeRef.current = inCompare || !viewRange ? null : [viewRange.startMs / 1000, viewRange.endMs / 1000];
    requestDraw();
  }, [viewRange, inCompare]);

  useEffect(() => {
    cursorXRef.current = null;
    cursor2XRef.current = null;
    clickedXRef.current = null;
    hoverXRef.current = null;
    syncCursorAttrs();
    requestDraw();
  }, [inCompare]);

  useEffect(() => {
    deltaModeRef.current = deltaMode;
    if (!deltaMode) {
      cursor2XRef.current = null;
      dragCursorRef.current = null;
      syncCursorAttrs();
      requestDraw();
    }
  }, [deltaMode]);

  /** Show this x range (null: the whole session), redraw, and tell the parent
   *  once the gesture settles. */
  const commitXRange = useCallback((range: [number, number] | null) => {
    xRangeRef.current = range;
    requestDraw();
    // Compare zoom is lap-relative: it must not leak into the session viewRange.
    if (compareRef.current) return;
    if (debounceTimerRef.current) clearTimeout(debounceTimerRef.current);
    debounceTimerRef.current = setTimeout(() => {
      onViewRangeChange(range && { startMs: range[0] * 1000, endMs: range[1] * 1000 });
    }, VIEW_RANGE_DEBOUNCE_MS);
  }, [onViewRangeChange]);

  const computeStripLayouts = useCallback((canvasH: number): StripLayout[] => {
    const plotH = canvasH - BOTTOM_AXIS_HEIGHT * fontScale;
    const overlay = chartMode === 'overlay';
    const stripH = overlay ? plotH : Math.max(MIN_STRIP_HEIGHT, plotH / activeChannels.length);
    return activeChannels.map((ac, i) => {
      const data = channelDataMap.get(ac.channelId);
      const units = data?.def.units ?? '';
      return {
        top: overlay ? 0 : i * stripH,
        height: stripH,
        channelId: ac.channelId,
        color: ac.color,
        label: (data?.def.shortName || `Ch${ac.channelId}`) + (units ? ` (${units})` : ''),
        units,
      };
    });
  }, [activeChannels, channelDataMap, chartMode, fontScale]);

  const timeToX = useCallback((t: number, xRange: [number, number], plotW: number): number => {
    return leftMargin + ((t - xRange[0]) / (xRange[1] - xRange[0])) * plotW;
  }, [leftMargin]);

  const xToTime = useCallback((px: number, xRange: [number, number], plotW: number): number => {
    return xRange[0] + ((px - leftMargin) / plotW) * (xRange[1] - xRange[0]);
  }, [leftMargin]);

  const draw = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const w = canvasSizeRef.current.w;
    const h = canvasSizeRef.current.h;
    if (w === 0 || h === 0) return;

    const xRange: [number, number] = xRangeRef.current || [0, sessionDuration];
    const plotW = w - leftMargin - rightMargin;
    const strips = computeStripLayouts(h);
    const xTicks = niceAxisTicks(xRange[0], xRange[1], Math.max(5, Math.floor(plotW / 80)));
    const sharedYRanges = new Map<string, [number, number]>();
    const colors = getChartColors(canvas);

    const dc: DrawContext = {
      ctx, w, h, lm: leftMargin, rm: rightMargin, plotW, xRange, xTicks, strips,
      channelDataMap, chartMode, sharedYRanges,
      timeToX: t => timeToX(t, xRange, plotW), overlayAxisLayout, session,
      smoothedYRanges: smoothedYRanges.current,
      needsDrawRef,
      colors,
      fontScale,
      cache: frameCache.current,
      compare: compareLaps && compareSeries ? { laps: compareLaps, series: compareSeries } : null,
    };
    if (compareLaps) dc.session = { ...session, logStartMs: null, lapMarkers: [] };

    // Every input the strips, axes and legend are drawn from. The y-ranges are
    // not here: a draw that is still easing one invalidates the layer itself.
    const key = [
      xRange[0], xRange[1], w, h, canvas.width, canvas.height,
      leftMargin, rightMargin, fontScale, chartMode,
      strips.map(s => `${s.channelId}:${s.top}:${s.height}:${s.color}:${s.label}`).join(','),
      Object.values(colors).join(','),
    ].join('|');

    const cached = staticLayer.current;
    if (cached && cached.key === key) {
      ctx.save();
      blitLayer(ctx, cached.canvas);
      drawCursors({ ...dc, strips: cached.strips, sharedYRanges: cached.sharedYRanges }, {
        cursorA: cursorXRef.current,
        cursorB: cursor2XRef.current,
        hoverT: hoverXRef.current,
        deltaMode: deltaModeRef.current,
      }, cached.axisY);
      ctx.restore();
      return;
    }

    // Mid-gesture the strips differ every frame, so caching them would cost a
    // blit and never pay it back. The layer is only built once a frame repeats
    // the previous frame's inputs, which is what hovering does.
    const stable = lastKeyRef.current === key && !lastEasedRef.current;
    let lctx = ctx;
    let lc: HTMLCanvasElement | null = null;
    if (stable) {
      lc = layerCanvas.current ??= document.createElement('canvas');
      if (lc.width !== canvas.width || lc.height !== canvas.height) {
        lc.width = canvas.width;
        lc.height = canvas.height;
      }
      const c2 = lc.getContext('2d');
      if (!c2) return;
      lctx = c2;
      // The same device-pixel mapping as the visible canvas, so the blit is a
      // 1:1 copy and never resamples at a fractional devicePixelRatio.
      lctx.setTransform(ctx.getTransform());
    }

    // The settled layer always holds every strip, so scrolling it needs no
    // redraw; only the throwaway mid-gesture draws skip what is out of view.
    const sdc: DrawContext = { ...dc, ctx: lctx };
    if (!lc) {
      const scroller = containerRef.current;
      if (scroller && scroller.clientHeight > 0 && h > scroller.clientHeight) {
        sdc.visibleBand = [scroller.scrollTop, scroller.scrollTop + scroller.clientHeight];
      }
    }
    // Overlay: the legend gets its own band above the plot so it never sits
    // on traces, lap labels or the delta panel.
    const legendBand = overlayLegendHeight(sdc);
    if (legendBand > 0) {
      sdc.strips = strips.map(st => ({ ...st, top: st.top + legendBand, height: Math.max(20, st.height - legendBand) }));
    }

    lctx.save();
    lctx.clearRect(0, 0, w, h);
    computeOverlayYRanges(sdc);
    drawStrips(sdc);
    drawOverlayLegend(sdc);
    drawCompareLegend(sdc);
    const axisY = drawXAxis(sdc);
    lctx.restore();

    // A y-range still easing means the next frame draws different strips, so
    // the layer only becomes reusable once it has settled.
    const eased = needsDrawRef.current;
    staticLayer.current = lc && !eased
      ? { canvas: lc, key, strips: sdc.strips, sharedYRanges, axisY }
      : null;
    lastKeyRef.current = key;
    lastEasedRef.current = eased;

    ctx.save();
    if (lc) blitLayer(ctx, lc);
    drawCursors({ ...dc, strips: sdc.strips, sharedYRanges }, {
      cursorA: cursorXRef.current,
      cursorB: cursor2XRef.current,
      hoverT: hoverXRef.current,
      deltaMode: deltaModeRef.current,
    }, axisY);

    ctx.restore();
  }, [session, sessionDuration, channelDataMap, computeStripLayouts, timeToX, leftMargin, rightMargin, chartMode, overlayAxisLayout, fontScale, compareLaps, compareSeries]);

  useEffect(() => {
    drawRef.current = draw;
    // A new draw means one of its inputs changed (samples, units, laps, theme),
    // and the key cannot see those -- so the cached layer no longer applies.
    staticLayer.current = null;
    lastKeyRef.current = '';
    requestDraw();
  }, [draw, requestDraw]);

  useEffect(() => () => {
    cancelAnimationFrame(rafIdRef.current);
    rafIdRef.current = 0;
  }, []);

  // Scrolling reveals strips a mid-gesture draw skipped, so it needs a frame to
  // put the full layer back up.
  useEffect(() => {
    const scroller = containerRef.current;
    if (!scroller) return;
    const onScroll = () => requestDraw();
    scroller.addEventListener('scroll', onScroll, { passive: true });
    return () => scroller.removeEventListener('scroll', onScroll);
  }, [requestDraw, activeChannels.length]);

  const numVisible = activeChannels.length;
  const requiredCanvasHeight = useMemo(() => {
    if (chartMode === 'overlay' || numVisible === 0) return 0; // 0 = use container height
    return numVisible * MIN_STRIP_HEIGHT + BOTTOM_AXIS_HEIGHT * fontScale;
  }, [chartMode, numVisible, fontScale]);

  useEffect(() => {
    const container = containerRef.current;
    const canvas = canvasRef.current;
    if (!container || !canvas) return;

    const resize = () => {
      const dpr = window.devicePixelRatio || 1;
      const rect = container.getBoundingClientRect();
      const w = Math.round(rect.width);
      const containerH = Math.round(rect.height);
      const h = requiredCanvasHeight > 0 ? Math.max(containerH, requiredCanvasHeight) : containerH;
      canvas.width = w * dpr;
      canvas.height = h * dpr;
      canvas.style.width = w + 'px';
      canvas.style.height = h + 'px';
      const ctx = canvas.getContext('2d');
      if (ctx) ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      canvasSizeRef.current = { w, h };
      requestDraw();
    };

    const ro = new ResizeObserver(resize);
    ro.observe(container);
    resize();

    return () => ro.disconnect();
  }, [requiredCanvasHeight, numVisible]); // re-run when the canvas appears or its required height changes

  const getEffectiveXRange = useCallback((): [number, number] => {
    return xRangeRef.current || [0, sessionDuration];
  }, [sessionDuration]);

  /** Publish cursor A at most every 60 ms while it follows the mouse, so the
   *  GPS map keeps up without re-rendering on every mousemove. */
  const scheduleCursorEmit = useCallback(() => {
    if (!onCursorTimeChange || cursorEmitTimer.current) return;
    cursorEmitTimer.current = setTimeout(() => {
      cursorEmitTimer.current = null;
      if (cursorXRef.current !== null) onCursorTimeChange(cursorXRef.current);
    }, 60);
  }, [onCursorTimeChange]);

  /** Publish t now, dropping a pending throttled emit. */
  const emitCursorNow = useCallback((t: number | null) => {
    if (cursorEmitTimer.current) {
      clearTimeout(cursorEmitTimer.current);
      cursorEmitTimer.current = null;
    }
    onCursorTimeChange?.(t);
  }, [onCursorTimeChange]);

  /** Delta cursor under the given canvas x, if any. */
  const cursorAtX = useCallback((mouseX: number): 'A' | 'B' | null => {
    if (!deltaModeRef.current) return null;
    const plotW = canvasSizeRef.current.w - leftMargin - rightMargin;
    if (plotW <= 0) return null;
    const xRange = getEffectiveXRange();
    const toPx = (t: number | null) => (t === null ? null : timeToX(t, xRange, plotW));
    return hitTestCursor(mouseX, toPx(cursorXRef.current), toPx(cursor2XRef.current), CURSOR_HIT_PX * fontScale);
  }, [getEffectiveXRange, timeToX, leftMargin, rightMargin, fontScale]);

  /** Channel whose label column is under (x, y), if its units can be changed.
   *  Separate mode only: in overlay mode channels share axes, so no menu. */
  const labelChannelAt = useCallback((mouseX: number, mouseY: number): number | null => {
    if (chartMode === 'overlay' || mouseX >= leftMargin) return null;
    const strip = computeStripLayouts(canvasSizeRef.current.h)
      .find(st => mouseY >= st.top && mouseY < st.top + st.height);
    if (!strip || convertibleUnits(channelDataMap.get(strip.channelId)?.def.units ?? '').length === 0) return null;
    return strip.channelId;
  }, [chartMode, leftMargin, computeStripLayouts, channelDataMap]);

  /** Move a dragged delta cursor to canvas x. */
  const moveDraggedCursor = useCallback((which: 'A' | 'B', mouseX: number) => {
    const plotW = canvasSizeRef.current.w - leftMargin - rightMargin;
    if (plotW <= 0) return;
    const xRange = getEffectiveXRange();
    const t = clamp(xToTime(mouseX, xRange, plotW), xRange[0], xRange[1]);
    if (which === 'A') {
      cursorXRef.current = t;
      clickedXRef.current = t;
      scheduleCursorEmit();
    } else {
      cursor2XRef.current = t;
    }
    syncCursorAttrs();
    requestDraw();
  }, [getEffectiveXRange, xToTime, leftMargin, rightMargin, scheduleCursorEmit, syncCursorAttrs]);

  // Store wheel handler deps in a ref so the native listener stays stable
  const wheelDepsRef = useRef({ sessionDuration, getEffectiveXRange, xToTime, commitXRange, leftMargin, rightMargin });
  useEffect(() => {
    wheelDepsRef.current = { sessionDuration, getEffectiveXRange, xToTime, commitXRange, leftMargin, rightMargin };
  }, [sessionDuration, getEffectiveXRange, xToTime, commitXRange, leftMargin, rightMargin]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const { sessionDuration: dur, getEffectiveXRange: getXR, xToTime: x2t, commitXRange: commit, leftMargin: lm, rightMargin: rm } = wheelDepsRef.current;
      const plotW = canvasSizeRef.current.w - lm - rm;
      if (plotW <= 0) return;

      const rect = canvas.getBoundingClientRect();
      const mouseX = e.clientX - rect.left;
      const xRange = getXR();
      const tAtMouse = x2t(mouseX, xRange, plotW);

      let delta = e.deltaY;
      if (e.deltaMode === 1) delta *= 40;
      if (e.deltaMode === 2) delta *= 800;
      const factor = Math.exp(delta * 0.0008);
      const newSpan = (xRange[1] - xRange[0]) * factor;

      const ratio = (mouseX - lm) / plotW;
      const newStart = tAtMouse - ratio * newSpan;
      commit(zoomWindow(newStart, newStart + newSpan, dur));
    };

    canvas.addEventListener('wheel', onWheel, { passive: false });
    return () => canvas.removeEventListener('wheel', onWheel);
  }, [numVisible]); // re-run when canvas appears (0→N channels)

  const handleMouseDown = useCallback((e: React.MouseEvent) => {
    if (e.button !== 0) return;

    const rect = canvasRef.current!.getBoundingClientRect();
    const mouseX = e.clientX - rect.left;
    const mouseY = e.clientY - rect.top;
    const labelHit = labelChannelAt(mouseX, mouseY);
    if (labelHit !== null) {
      setUnitMenu({ channelId: labelHit, x: mouseX, y: mouseY });
      return;
    }
    const hit = cursorAtX(mouseX);
    if (hit) {
      dragCursorRef.current = hit;
      setCursorStyle('ew-resize');
      return;
    }
    isDraggingRef.current = true;
    setCursorStyle('grabbing');
    dragStartRef.current = { mouseX, xRange: [...getEffectiveXRange()] as [number, number] };
  }, [getEffectiveXRange, cursorAtX, labelChannelAt]);

  const handleMouseMove = useCallback((e: React.MouseEvent) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const mouseX = e.clientX - rect.left;
    const plotW = canvasSizeRef.current.w - leftMargin - rightMargin;
    if (plotW <= 0) return;

    if (dragCursorRef.current) {
      moveDraggedCursor(dragCursorRef.current, mouseX);
    } else if (isDraggingRef.current && dragStartRef.current) {
      const dx = mouseX - dragStartRef.current.mouseX;
      const origRange = dragStartRef.current.xRange;
      const span = origRange[1] - origRange[0];
      const timeDelta = -(dx / plotW) * span;
      commitXRange(clampWindow(origRange[0] + timeDelta, origRange[1] + timeDelta, sessionDuration));
    } else {
      const overLabel = labelChannelAt(mouseX, e.clientY - rect.top) !== null;
      setCursorStyle(overLabel ? 'pointer' : deltaModeRef.current && cursorAtX(mouseX) ? 'ew-resize' : 'crosshair');
      // Update hover cursor (always, regardless of delta mode)
      const xRange = getEffectiveXRange();
      const t = xToTime(mouseX, xRange, plotW);
      hoverXRef.current = clamp(t, xRange[0], xRange[1]);
      // In non-delta mode, the hover IS the cursor
      if (!deltaModeRef.current) {
        cursorXRef.current = hoverXRef.current;
        scheduleCursorEmit();
      }
      requestDraw();
    }
  }, [sessionDuration, getEffectiveXRange, xToTime, commitXRange, leftMargin, rightMargin, scheduleCursorEmit, moveDraggedCursor, cursorAtX, labelChannelAt]);

  /** Place a cursor where the user clicked or tapped. In delta mode the first
   *  goes to A and later ones move B (shift moves A); otherwise it is the cursor. */
  const placeCursorAt = useCallback((t: number, shift: boolean) => {
    if (deltaModeRef.current && !shift && cursorXRef.current !== null) {
      cursor2XRef.current = t;
    } else {
      cursorXRef.current = t;
      // Publish the placed cursor right away (GPS marker, etc.) instead
      // of waiting on the hover throttle, and remember it for mouse leave.
      clickedXRef.current = t;
      emitCursorNow(t);
    }
    syncCursorAttrs();
    requestDraw();
  }, [emitCursorNow, syncCursorAttrs]);

  const handleMouseUp = useCallback((e: React.MouseEvent) => {
    if (dragCursorRef.current) {
      // End of a cursor drag — never a click/re-place.
      dragCursorRef.current = null;
      if (cursorXRef.current !== null) onCursorTimeChange?.(cursorXRef.current);
      return;
    }
    const wasDragging = isDraggingRef.current;
    const dragStart = dragStartRef.current;
    isDraggingRef.current = false;
    setCursorStyle('crosshair');

    if (wasDragging && dragStart && canvasRef.current) {
      const rect = canvasRef.current.getBoundingClientRect();
      const mouseX = e.clientX - rect.left;
      const dx = Math.abs(mouseX - dragStart.mouseX);

      if (dx < 3) {
        const plotW = canvasSizeRef.current.w - leftMargin - rightMargin;
        const xRange = getEffectiveXRange();
        placeCursorAt(clamp(xToTime(mouseX, xRange, plotW), xRange[0], xRange[1]), e.shiftKey);
      }
    }
    dragStartRef.current = null;
  }, [getEffectiveXRange, xToTime, leftMargin, rightMargin, onCursorTimeChange, placeCursorAt]);

  const handleMouseLeave = useCallback(() => {
    isDraggingRef.current = false;
    dragCursorRef.current = null;
    setCursorStyle('crosshair');
    dragStartRef.current = null;
    hoverXRef.current = null;
    if (!deltaModeRef.current) {
      // The hover cursor goes away with the mouse, but a click-placed cursor
      // stays (and keeps the GPS marker where the user put it).
      cursorXRef.current = clickedXRef.current;
      emitCursorNow(clickedXRef.current);
    }
    requestDraw();
  }, [emitCursorNow]);

  const handleTouchStart = useCallback((e: React.TouchEvent) => {
    e.preventDefault();
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const touches = e.touches;

    if (touches.length === 1) {
      const t = touches[0];
      const x = t.clientX - rect.left;
      const y = t.clientY - rect.top;
      dragCursorRef.current = cursorAtX(x);
      touchStartRef.current = {
        x, y,
        t: Date.now(),
        xRange: [...getEffectiveXRange()] as [number, number],
      };
      pinchStartRef.current = null;
    } else if (touches.length === 2) {
      const t1 = touches[0];
      const t2 = touches[1];
      const distance = Math.hypot(t1.clientX - t2.clientX, t1.clientY - t2.clientY);
      const centerX = ((t1.clientX + t2.clientX) / 2) - rect.left;
      pinchStartRef.current = {
        distance,
        xRange: [...getEffectiveXRange()] as [number, number],
        centerX,
      };
      touchStartRef.current = null;
      dragCursorRef.current = null;
    }
  }, [getEffectiveXRange, cursorAtX]);

  const handleTouchMove = useCallback((e: React.TouchEvent) => {
    e.preventDefault();
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const plotW = canvasSizeRef.current.w - leftMargin - rightMargin;
    if (plotW <= 0) return;
    const touches = e.touches;

    if (touches.length === 1 && dragCursorRef.current) {
      moveDraggedCursor(dragCursorRef.current, touches[0].clientX - rect.left);
    } else if (touches.length === 1 && touchStartRef.current) {
      const t = touches[0];
      const x = t.clientX - rect.left;
      const dx = x - touchStartRef.current.x;
      const origRange = touchStartRef.current.xRange;
      const span = origRange[1] - origRange[0];
      const timeDelta = -(dx / plotW) * span;
      commitXRange(clampWindow(origRange[0] + timeDelta, origRange[1] + timeDelta, sessionDuration));
    } else if (touches.length === 2 && pinchStartRef.current) {
      const t1 = touches[0];
      const t2 = touches[1];
      const currentDistance = Math.hypot(t1.clientX - t2.clientX, t1.clientY - t2.clientY);
      const { distance: initDist, xRange: origRange, centerX } = pinchStartRef.current;
      if (currentDistance <= 0 || initDist <= 0) return;

      const factor = initDist / currentDistance; // >1 = zoom in, <1 = zoom out
      const span = origRange[1] - origRange[0];
      const newSpan = span * factor;
      const tAtCenter = xToTime(centerX, origRange, plotW);
      const ratio = (centerX - leftMargin) / plotW;
      const newStart = tAtCenter - ratio * newSpan;
      commitXRange(zoomWindow(newStart, newStart + newSpan, sessionDuration));
    }
  }, [sessionDuration, xToTime, commitXRange, leftMargin, rightMargin, moveDraggedCursor]);

  const handleTouchEnd = useCallback((e: React.TouchEvent) => {
    e.preventDefault();
    const canvas = canvasRef.current;
    if (!canvas) return;
    const remainingTouches = e.touches.length;

    if (remainingTouches === 0 && dragCursorRef.current) {
      dragCursorRef.current = null;
      touchStartRef.current = null;
      if (cursorXRef.current !== null) onCursorTimeChange?.(cursorXRef.current);
    } else if (remainingTouches === 0) {
      if (touchStartRef.current && e.changedTouches.length > 0) {
        const touch = e.changedTouches[0];
        const rect = canvas.getBoundingClientRect();
        const endX = touch.clientX - rect.left;
        const endY = touch.clientY - rect.top;
        const dx = Math.abs(endX - touchStartRef.current.x);
        const dy = Math.abs(endY - touchStartRef.current.y);
        const duration = Date.now() - touchStartRef.current.t;
        const totalMovement = Math.hypot(dx, dy);

        if (totalMovement < 10 && duration < 300) {
          const plotW = canvasSizeRef.current.w - leftMargin - rightMargin;
          const xRange = getEffectiveXRange();
          placeCursorAt(clamp(xToTime(endX, xRange, plotW), xRange[0], xRange[1]), e.shiftKey);
        }
      }
      touchStartRef.current = null;
      pinchStartRef.current = null;
    } else if (remainingTouches === 1 && pinchStartRef.current) {
      // Transitioned from pinch to single finger — restart pan
      pinchStartRef.current = null;
      const rect = canvas.getBoundingClientRect();
      const t = e.touches[0];
      touchStartRef.current = {
        x: t.clientX - rect.left,
        y: t.clientY - rect.top,
        t: Date.now(),
        xRange: [...getEffectiveXRange()] as [number, number],
      };
    }
  }, [getEffectiveXRange, xToTime, onCursorTimeChange, leftMargin, rightMargin, placeCursorAt]);

  const resetZoom = useCallback(() => {
    cursorXRef.current = null;
    cursor2XRef.current = null;
    clickedXRef.current = null;
    emitCursorNow(null);
    syncCursorAttrs();
    commitXRange(null);
  }, [commitXRange, emitCursorNow, syncCursorAttrs]);

  const openImageExport = useCallback(() => {
    const spec: ChartExportSpec = {
      fileName,
      metadata: session.metadata,
      channels: activeChannels.flatMap(ac => {
        const data = channelDataMap.get(ac.channelId);
        if (!data) return [];
        return [{
          channelId: ac.channelId,
          name: data.def.shortName,
          units: data.def.units,
          color: toDarkChartColor(ac.color),
          samples: data.allSamples,
        }];
      }),
      xRange: getEffectiveXRange(),
      sessionDurationSec: sessionDuration,
      chartMode,
      lapMarkers: compareLaps ? [] : session.lapMarkers,
      exportedAt: new Date(),
    };
    setImageExportSpec(spec);
  }, [fileName, session, activeChannels, channelDataMap, getEffectiveXRange, sessionDuration, chartMode, compareLaps]);

  // Modal re-registers its Escape listener whenever onClose changes identity.
  const closeImageExport = useCallback(() => setImageExportSpec(null), []);

  if (activeChannels.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center h-full gap-3 text-muted-foreground">
        <svg width="48" height="48" viewBox="0 0 48 48" fill="none">
          <path d="M4 24 L12 12 L20 30 L28 18 L36 26 L44 16" stroke="hsl(var(--border))" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/>
        </svg>
        <p className="text-sm">Select channels from the left panel to plot</p>
      </div>
    );
  }

  return (
    <div className="flex flex-col h-full relative" data-testid="chart-container">
      <div ref={toolbarRef} className="flex items-center justify-between px-3 py-1.5 border-b border-border flex-shrink-0">
        <div className="flex items-center gap-2">
          {compareLaps ? (
            <span
              data-testid="lap-compare-chip"
              className="inline-flex items-center gap-1.5 pl-2 pr-1 py-0.5 rounded-full border border-primary/30 bg-primary/10 text-xs text-foreground"
            >
              <span className="text-muted-foreground">Compare:</span>
              {compareLaps.map((lap, i) => (
                <span key={lap.index} className="inline-flex items-center gap-1 tabular">
                  <span className="inline-block w-2 h-2 rounded-sm" style={{ background: lapColor(i) }} aria-hidden />
                  Lap {lap.lapNumber} <span className="text-muted-foreground">{formatLapTime(lap.durationMs / 1000)}</span>
                </span>
              ))}
              <button
                type="button"
                onClick={onClearLapSelection}
                aria-label="Exit lap compare"
                className="p-0.5 rounded-full hover:bg-muted/50 text-muted-foreground hover:text-foreground"
              >
                <X className="w-3 h-3" />
              </button>
            </span>
          ) : (
          <span className="text-xs text-muted-foreground">
            {viewRange
              ? `${formatChartElapsed(viewRange.startMs, session.logStartMs)} — ${formatChartElapsed(viewRange.endMs, session.logStartMs)}`
              : session.logStartMs !== null
                ? `${formatChartElapsed(0, session.logStartMs)} — ${formatChartElapsed(session.durationMs, session.logStartMs)}`
                : `Full session: ${formatChartElapsed(session.durationMs, session.logStartMs)}`
            }
          </span>
          )}
        </div>
        <div className="flex items-center gap-1.5">
          <button
            onClick={() => setDeltaMode(prev => !prev)}
            className={`flex items-center gap-1 px-2 py-1 rounded text-xs transition-colors ${
              deltaMode
                ? 'bg-cyan-500/15 text-cyan-400 border border-cyan-500/30'
                : 'text-muted-foreground hover:text-foreground hover:bg-muted/50'
            }`}
            title="Toggle delta measurement mode"
            data-testid="delta-toggle"
          >
            Δ Delta
          </button>
          <button
            onClick={openImageExport}
            className="flex items-center gap-1 px-2 py-1 rounded text-xs text-muted-foreground hover:text-foreground hover:bg-muted/50 transition-colors"
            title="Save image"
            aria-label="Save image"
            data-testid="save-image"
          >
            <ImageDown className="w-4 h-4" />
          </button>
          {viewRange && (
            <button
              onClick={resetZoom}
              className="flex items-center gap-1.5 px-2 py-1 rounded text-xs text-muted-foreground hover:text-foreground hover:bg-muted/50 transition-colors"
              title="Reset zoom"
              data-testid="reset-zoom"
            >
              <RotateCcw className="w-3 h-3" />
              Reset
            </button>
          )}
          <span className="text-xs text-muted-foreground ml-1">scroll to zoom · drag to pan</span>
        </div>
      </div>

      {/* Canvas container — scrollable in separate mode when many channels */}
      <div
        ref={containerRef}
        className="flex-1 min-h-0 relative overflow-y-auto overflow-x-hidden"
        style={{ cursor: 'crosshair' }}
      >
        <canvas
          ref={canvasRef}
          onMouseDown={handleMouseDown}
          onMouseMove={handleMouseMove}
          onMouseUp={handleMouseUp}
          onMouseLeave={handleMouseLeave}
          onDoubleClick={() => commitXRange(null)}
          onTouchStart={handleTouchStart}
          onTouchMove={handleTouchMove}
          onTouchEnd={handleTouchEnd}
          style={{ touchAction: 'none' }}
          data-testid="telemetry-canvas"
        />
      </div>

      {deltaMode && (
        <DeltaPanel store={deltaStore} channels={activeChannels} channelDataMap={channelDataMap} onClose={() => setDeltaMode(false)} />
      )}

      {unitMenu && (() => {
        const chan = resolveChannel(unitMenu.channelId, session, derivedChannels);
        if (!chan) return null;
        const defaultUnit = resolveDisplayUnit(chan.shortName, chan.units, { unitSystem: prefs.unitSystem, unitOverrides: {} });
        return (
          <ChartUnitMenu
            name={chan.shortName}
            options={overrideUnitOptions(chan.units, defaultUnit)}
            current={resolveDisplayUnit(chan.shortName, chan.units, prefs)}
            defaultUnit={defaultUnit}
            x={Math.min(unitMenu.x + 4, Math.max(0, canvasSizeRef.current.w - 180))}
            y={unitMenu.y + 4 + (toolbarRef.current?.offsetHeight ?? 0) - (containerRef.current?.scrollTop ?? 0)}
            onPick={unit => {
              const next = { ...prefs.unitOverrides };
              if (unit) next[chan.shortName] = unit; else delete next[chan.shortName];
              updatePrefs({ unitOverrides: next });
              setUnitMenu(null);
            }}
            onClose={() => setUnitMenu(null)}
          />
        );
      })()}

      <Presence show={!!imageExportSpec}>
        {imageExportSpec && (
        <ImageExportDialog spec={imageExportSpec} onClose={closeImageExport} />
        )}
      </Presence>
    </div>
  );
}
