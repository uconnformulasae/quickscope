/**
 * Shared types, constants, and pure helper functions for the telemetry chart.
 */
import type { ChannelSample } from './xrk-parser';
import type { ActiveChannel, TimeRange, DerivedChannel, ChartMode } from './useXRKStore';
import type { XRKSession } from './xrk-parser';
import type { LapWindow } from './lap-compare';
import type { CursorStore } from './cursorStore';
import { lowerBound, nearestSampleIndex, sampleLowerBound, sampleUpperBound } from './binary-search';

// ─── Types ──────────────────────────────────────────────────────────────────

export interface TelemetryChartProps {
  session: XRKSession;
  activeChannels: ActiveChannel[];
  viewRange: TimeRange | null;
  onViewRangeChange: (range: TimeRange | null) => void;
  derivedChannels?: DerivedChannel[];
  derivedSamplesMap?: Map<number, ChannelSample[]>;
  cursorTime?: number | null;
  /** Live cursor shared with the rest of the app; takes the place of
   *  `cursorTime` and lets the chart follow it without a React re-render. */
  cursorStore?: CursorStore;
  onCursorTimeChange?: (t: number | null) => void;
  /** A placed chart cursor (click or tap), not a hover. Seeks a linked video. */
  onCursorSeek?: (t: number) => void;
  chartMode?: ChartMode;
  /** Loaded session file name, used by Save image */
  fileName?: string | null;
  /** Laps selected for compare (lap window indices, selection order). 2+ → compare mode. */
  selectedLaps?: number[];
  onClearLapSelection?: () => void;
}

/** Lap compare mode: x is lap-relative time. `series` holds, per channel, one
 *  lap-relative sample array per lap in `laps` order (series[0] is also the
 *  channel's allSamples in channelDataMap). */
export interface CompareContext {
  laps: LapWindow[];
  series: Map<number, ChannelSample[][]>;
}

export interface StripLayout {
  top: number;
  height: number;
  channelId: number;
  color: string;
  label: string;
  units: string;
}

/** Shared context passed to all chart drawing functions */
export interface DrawContext {
  ctx: CanvasRenderingContext2D;
  w: number;
  h: number;
  lm: number; // left margin
  rm: number; // right margin
  plotW: number;
  xRange: [number, number];
  xTicks: number[];
  strips: StripLayout[];
  channelDataMap: Map<number, { def: { shortName: string; units: string; color: string }; allSamples: ChannelSample[] }>;
  chartMode: ChartMode;
  sharedYRanges: Map<string, [number, number]>;
  timeToX: (t: number, xRange: [number, number], plotW: number) => number;
  overlayAxisLayout: { unitAxes: Map<string, { side: 'left' | 'right'; sideIndex: number }>; axisCount: number };
  session: XRKSession;
  smoothedYRanges: Map<string, [number, number]>;
  needsDrawRef: { current: boolean };
  colors: ChartColors;
  /** UI scale preference: multiplies font sizes, pills and axis margins. */
  fontScale: number;
  /** Non-null in lap compare mode. */
  compare: CompareContext | null;
  /** Height of the band above the strips (overlay legend); 0 when none. */
  topInset?: number;
  /** Per-series results kept between frames (see ChartFrameCache). Optional:
   *  without it every frame recomputes, which is what the tests rely on. */
  cache?: ChartFrameCache;
}

/** What one frame worked out for one sample array at one zoom. */
export interface ChartSeriesCacheEntry extends SeriesScan {
  x0: number; x1: number; plotW: number; lm: number;
  /** Visible index range [start, end) into the sample array. */
  start: number; end: number;
}

/**
 * Most redraws change nothing about the traces: the cursor moved, or a
 * y-range is easing towards its target. Keyed by the sample array itself, so
 * a channel whose data changes (a new array) misses, and unloaded channels
 * are collected with their arrays.
 */
export type ChartFrameCache = WeakMap<ChannelSample[], ChartSeriesCacheEntry>;

// ─── Light-mode color overrides ─────────────────────────────────────────────
// Dark-mode channel colors that lack contrast on #f0f1f5 (light bg).
// Each maps to a darker variant of the same hue (≥ 3.5:1 ratio).
const LIGHT_COLOR_MAP: Record<string, string> = {
  '#f77f00': '#c2410c', // racing orange → orange-700
  '#3de06a': '#15803d', // electric green → green-700
  '#22d3ee': '#0e7490', // cyan → cyan-700
  '#facc15': '#a16207', // yellow → yellow-700
  '#06b6d4': '#0f766e', // teal → teal-700
  '#84cc16': '#4d7c0f', // lime → lime-700
  '#10b981': '#047857', // emerald → emerald-700
  '#fb923c': '#b45309', // amber → amber-700
  '#38bdf8': '#0284c7', // sky → sky-600
  '#a3e635': '#65a30d', // lime bright → lime-600
  '#f43f5e': '#be123c', // rose → rose-700
  '#ec4899': '#be185d', // pink → pink-700
  '#a855f7': '#7c3aed', // purple → violet-600
};

/** Map a channel color to a light-mode variant if needed. */
export function resolveChartColor(hex: string, theme: 'dark' | 'light'): string {
  if (theme === 'dark') return hex;
  return LIGHT_COLOR_MAP[hex.toLowerCase()] || LIGHT_COLOR_MAP[hex] || hex;
}

const DARK_COLOR_MAP: Record<string, string> = Object.fromEntries(
  Object.entries(LIGHT_COLOR_MAP).map(([dark, light]) => [light, dark]),
);

/** Inverse of resolveChartColor: map a light-mode variant back to its dark-mode colour. */
export function toDarkChartColor(hex: string): string {
  return DARK_COLOR_MAP[hex.toLowerCase()] || hex;
}

// ─── Constants ──────────────────────────────────────────────────────────────

export const LEFT_MARGIN = 60;
export const RIGHT_MARGIN = 12;
export const BOTTOM_AXIS_HEIGHT = 36;
export const MIN_STRIP_HEIGHT = 140;
export const AXIS_WIDTH = 50;
export const MONO_FONT = 'JetBrains Mono, monospace';

/** Canvas font string for a base pixel size times the UI scale. */
export function scaledFont(px: number, scale: number, weight?: 'bold'): string {
  return `${weight ? `${weight} ` : ''}${Math.round(px * scale)}px ${MONO_FONT}`;
}

export interface ChartColors {
  grid: string;
  text: string;
  cursor: string;
  cursorPill: string;
  cursorPillText: string;
  deltaFill: string;
  deltaLine: string;
  deltaPanel: string;
  deltaAccent: string;
  separator: string;
  hoverLine: string;
  lapMarker: string;
  lapText: string;
}

export function getChartColors(el: HTMLElement): ChartColors {
  const s = getComputedStyle(el);
  return {
    grid: s.getPropertyValue('--chart-grid').trim(),
    text: s.getPropertyValue('--chart-text').trim(),
    cursor: s.getPropertyValue('--chart-cursor').trim(),
    cursorPill: s.getPropertyValue('--chart-cursor-pill').trim(),
    cursorPillText: s.getPropertyValue('--chart-cursor-pill-text').trim(),
    deltaFill: s.getPropertyValue('--chart-delta-fill').trim(),
    deltaLine: s.getPropertyValue('--chart-delta-line').trim(),
    deltaPanel: s.getPropertyValue('--chart-delta-panel').trim(),
    deltaAccent: s.getPropertyValue('--chart-delta-accent').trim(),
    separator: s.getPropertyValue('--chart-separator').trim(),
    hoverLine: s.getPropertyValue('--chart-hover-line').trim(),
    lapMarker: s.getPropertyValue('--chart-lap-marker').trim(),
    lapText: s.getPropertyValue('--chart-lap-text').trim(),
  };
}

export const DEBOUNCE_MS = 100;

// ─── Pure Helpers ───────────────────────────────────────────────────────────

export function clamp(v: number, lo: number, hi: number) {
  return Math.max(lo, Math.min(hi, v));
}

/** Given a sorted-by-timestamp sample array, find the index of the nearest sample to `t`. */
/** Interpolate value at time `t` given sorted samples.
 *  Finds the bracketing pair that `t` falls between and lerps. */
export function interpolateValue(samples: ChannelSample[], tMs: number): number | null {
  if (samples.length === 0) return null;
  if (tMs <= samples[0].timestamp) return samples[0].value;
  if (tMs >= samples[samples.length - 1].timestamp) return samples[samples.length - 1].value;
  const lo = sampleLowerBound(samples, tMs);
  // lo is the first index >= tMs; interpolate between lo-1 and lo
  if (lo <= 0) return samples[0].value;
  const a = samples[lo - 1];
  const b = samples[lo];
  if (b.timestamp === a.timestamp) return a.value;
  const frac = (tMs - a.timestamp) / (b.timestamp - a.timestamp);
  return a.value + frac * (b.value - a.value);
}

/** Snap to nearest real sample and return its value + timestamp. */
export function nearestSample(samples: ChannelSample[], tMs: number): ChannelSample | null {
  if (samples.length === 0) return null;
  return samples[nearestSampleIndex(samples, tMs)];
}

export function brightenColor(hex: string, amount: number): string {
  // Expand shorthand #rgb to #rrggbb so it parses as three byte pairs.
  if (/^#[0-9a-f]{3}$/i.test(hex)) {
    hex = `#${hex[1]}${hex[1]}${hex[2]}${hex[2]}${hex[3]}${hex[3]}`;
  }
  const r = parseInt(hex.slice(1, 3), 16);
  const g = parseInt(hex.slice(3, 5), 16);
  const b = parseInt(hex.slice(5, 7), 16);
  const nr = clamp(Math.round(r + (255 - r) * amount), 0, 255);
  const ng = clamp(Math.round(g + (255 - g) * amount), 0, 255);
  const nb = clamp(Math.round(b + (255 - b) * amount), 0, 255);
  return `#${nr.toString(16).padStart(2, '0')}${ng.toString(16).padStart(2, '0')}${nb.toString(16).padStart(2, '0')}`;
}

/** Generate nice tick values for a range. */
export function niceAxisTicks(min: number, max: number, maxTicks: number): number[] {
  const range = max - min;
  if (range <= 0 || !isFinite(range)) return [min];

  const safeMaxTicks = Math.max(2, maxTicks);
  const roughStep = range / safeMaxTicks;
  if (!isFinite(roughStep) || roughStep <= 0) return [min];

  const mag = Math.pow(10, Math.floor(Math.log10(roughStep)));
  const residual = roughStep / mag;
  let niceStep: number;
  if (residual <= 1.5) niceStep = 1 * mag;
  else if (residual <= 3) niceStep = 2 * mag;
  else if (residual <= 7) niceStep = 5 * mag;
  else niceStep = 10 * mag;

  const ticks: number[] = [];
  const start = Math.ceil(min / niceStep) * niceStep;
  for (let v = start; v <= max + niceStep * 0.001; v += niceStep) {
    ticks.push(v);
  }
  return ticks;
}

/** Format a value compactly. */
export function formatValue(v: number): string {
  const abs = Math.abs(v);
  if (abs === 0) return '0';
  if (abs >= 10000) return v.toFixed(0);
  if (abs >= 100) return v.toFixed(1);
  if (abs >= 1) return v.toFixed(2);
  return v.toFixed(3);
}

/** Format time in seconds for the x-axis.
 *  Precision adapts to tick spacing so zoomed-in views show milliseconds. */
export function formatTimeSec(sec: number, tickStep?: number): string {
  // Determine decimal places from tick spacing
  let decimals = 1;
  if (tickStep !== undefined) {
    if (tickStep < 0.095) decimals = 3;
    else if (tickStep < 0.95) decimals = 2;
  }

  const absSec = Math.abs(sec);
  const factor = 10 ** decimals;
  const roundedTotal = Math.round(absSec * factor) / factor;
  // Only signed if it's still nonzero at this precision (no "-0.0s").
  const sign = sec < 0 && roundedTotal > 0 ? '-' : '';
  const mins = Math.floor(roundedTotal / 60);
  const secs = roundedTotal % 60;
  if (mins > 0) {
    return `${sign}${mins}:${secs.toFixed(decimals).padStart(decimals + 3, '0')}`;
  }
  return `${sign}${secs.toFixed(decimals)}s`;
}

/**
 * Min-max per-pixel trace for rendering optimization.
 * For each pixel column, keeps the first, min, max, and last samples
 * in temporal order. Produces pixel-identical output to drawing all
 * points, while reducing Canvas2D draw calls for dense data.
 *
 * Returns the original array unchanged when point density is already
 * low enough (fewer than 4 points per pixel on average).
 */
export function minMaxTrace(
  samples: ChannelSample[],
  timeToX: (tSec: number) => number,
  plotW: number,
): ChannelSample[] {
  return scanSeries(samples, 0, samples.length, timeToX, plotW, 0, -1).trace;
}

/** Index range [start, end) of the samples a window shows: the samples inside
 *  it, a little padding, and one neighbour each side so the line runs to the
 *  plot edge. A range, not a copy -- callers index into `samples`. */
export function visibleSampleRange(samples: ChannelSample[], xRange: [number, number]): [number, number] {
  if (samples.length === 0) return [0, 0];
  const rangePad = (xRange[1] - xRange[0]) * 0.02;
  const lo = (xRange[0] - rangePad) * 1000;
  const hi = (xRange[1] + rangePad) * 1000;
  const start = Math.max(0, sampleLowerBound(samples, lo) - 1);
  const end = Math.min(samples.length, sampleUpperBound(samples, hi) + 1);
  return [start, end];
}

/** Everything a frame needs from one series, from one walk over it. */
export interface SeriesScan {
  /** Min-max reduced samples to stroke (see minMaxTrace). */
  trace: ChannelSample[];
  /** Lowest and highest value in [start, end); [Infinity, -Infinity] when empty. */
  valueRange: [number, number];
  /** Extreme finite samples with startMs <= timestamp <= endMs, or null. */
  minMax: { min: ChannelSample; max: ChannelSample } | null;
}

/**
 * Walk samples[start, end) once and produce the trace to draw, the value
 * range for the y-axis and the min/max markers. These used to be three
 * separate walks over the same samples on every frame.
 *
 * The trace is the samples themselves when there are fewer than 4 per pixel;
 * otherwise each pixel column keeps its first, min, max and last sample, which
 * draws identically.
 */
export function scanSeries(
  samples: ChannelSample[],
  start: number,
  end: number,
  timeToX: (tSec: number) => number,
  plotW: number,
  startMs: number,
  endMs: number,
): SeriesScan {
  let mn = Infinity, mx = -Infinity;
  let min: ChannelSample | null = null;
  let max: ChannelSample | null = null;
  const note = (s: ChannelSample) => {
    const v = s.value;
    if (v < mn) mn = v;
    if (v > mx) mx = v;
    if (s.timestamp >= startMs && s.timestamp <= endMs && Number.isFinite(v)) {
      if (!min || v < min.value) min = s;
      if (!max || v > max.value) max = s;
    }
  };
  const done = (trace: ChannelSample[]): SeriesScan => ({
    trace, valueRange: [mn, mx], minMax: min && max ? { min, max } : null,
  });

  if (end - start <= plotW * 4) {
    for (let k = start; k < end; k++) note(samples[k]);
    return done(start === 0 && end === samples.length ? samples : samples.slice(start, end));
  }

  const trace: ChannelSample[] = [];
  let i = start;

  while (i < end) {
    const px = Math.round(timeToX(samples[i].timestamp / 1000));
    let minIdx = i, maxIdx = i;
    let j = i + 1;
    note(samples[i]);

    while (j < end && Math.round(timeToX(samples[j].timestamp / 1000)) === px) {
      const val = samples[j].value;
      note(samples[j]);
      if (Number.isFinite(val)) {
        if (!Number.isFinite(samples[minIdx].value) || val < samples[minIdx].value) minIdx = j;
        if (!Number.isFinite(samples[maxIdx].value) || val > samples[maxIdx].value) maxIdx = j;
      }
      j++;
    }

    const lastIdx = j - 1;

    // Emit first sample (entry point for this pixel)
    trace.push(samples[i]);

    // Emit min and max in temporal order (skip if same as first or last)
    const lo = Math.min(minIdx, maxIdx);
    const hi = Math.max(minIdx, maxIdx);
    if (lo > i && lo < lastIdx) trace.push(samples[lo]);
    if (hi > i && hi < lastIdx && hi !== lo) trace.push(samples[hi]);

    // Emit last sample (exit point, skip if same as first)
    if (lastIdx > i) trace.push(samples[lastIdx]);

    i = j;
  }

  return done(trace);
}

// ─── Min/max markers ────────────────────────────────────────────────────────

/** Min and max sample with startMs <= timestamp <= endMs (finite values only),
 *  or null when the window holds none. Samples must be sorted by time. */
export function visibleMinMax(
  samples: ChannelSample[], startMs: number, endMs: number,
): { min: ChannelSample; max: ChannelSample } | null {
  const lo = sampleLowerBound(samples, startMs);
  let min: ChannelSample | null = null;
  let max: ChannelSample | null = null;
  for (let i = lo; i < samples.length && samples[i].timestamp <= endMs; i++) {
    const s = samples[i];
    if (!Number.isFinite(s.value)) continue;
    if (!min || s.value < min.value) min = s;
    if (!max || s.value > max.value) max = s;
  }
  return min && max ? { min, max } : null;
}

/** Top-left corner for a label box next to a point: 6px to the right, flipped
 *  to the left when it would overflow, y centred on the point and clamped. */
export function placeLabelBox(
  pointX: number, pointY: number, boxW: number, boxH: number,
  bounds: { left: number; right: number; top: number; bottom: number },
): { x: number; y: number } {
  const GAP = 6;
  let x = pointX + GAP;
  if (x + boxW > bounds.right) x = pointX - GAP - boxW;
  x = Math.max(bounds.left, x);
  const y = clamp(pointY - boxH / 2, bounds.top, bounds.bottom - boxH);
  return { x, y };
}

/** Black or white text, whichever reads on the given fill. */
export function contrastText(hex: string): '#000' | '#fff' {
  if (!/^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(hex)) return '#fff';
  const h = hex.replace('#', '');
  const n = h.length === 3 ? h.split('').map(c => c + c).join('') : h;
  const [r, g, b] = [0, 2, 4].map(i => parseInt(n.slice(i, i + 2), 16) / 255)
    .map(c => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return lum > 0.5 ? '#000' : '#fff';
}

// ─── Label layout ───────────────────────────────────────────────────────────

/** Place legend entries left-to-right, wrapping to a new row when the next
 *  one would pass maxWidth. Returns each entry's row and x offset. */
export function layoutLegendRows(widths: number[], maxWidth: number, gap: number): { row: number; x: number }[] {
  const out: { row: number; x: number }[] = [];
  let row = 0, x = 0;
  for (const w of widths) {
    if (x > 0 && x + w > maxWidth) { row++; x = 0; }
    out.push({ row, x });
    x += w + gap;
    if (w > maxWidth) { row++; x = 0; }
  }
  return out;
}

/** Which centred labels to draw so none overlaps the previous one shown. */
export function thinLabels(xs: number[], widths: number[], minGap: number): boolean[] {
  let lastRight = -Infinity;
  return xs.map((x, i) => {
    const left = x - widths[i] / 2;
    if (left < lastRight + minGap) return false;
    lastRight = x + widths[i] / 2;
    return true;
  });
}

export interface LabelRect { x: number; y: number; w: number; h: number }
/** Trace pixels, xs ascending (as produced by minMaxTrace). */
export interface TracePoints { xs: number[]; ys: number[] }

/** Trace points falling inside a rect (cheap: binary search on x). */
function pointsInside(r: LabelRect, traces: TracePoints[]): number {
  let n = 0;
  for (const t of traces) {
    for (let i = lowerBound(t.xs, r.x); i < t.xs.length && t.xs[i] <= r.x + r.w; i++) {
      if (t.ys[i] >= r.y && t.ys[i] <= r.y + r.h) n++;
    }
  }
  return n;
}

/**
 * Where to put a min/max value box next to its point: tries above/below and
 * right/left (preferred side first), kept inside `bounds`, and picks the spot
 * that overlaps no already-placed box and that the fewest trace points cross.
 */
export function chooseLabelBox(
  px: number, py: number, w: number, h: number,
  bounds: { left: number; right: number; top: number; bottom: number },
  prefer: 'above' | 'below',
  traces: TracePoints[],
  placed: LabelRect[],
): { x: number; y: number } {
  const GAP = 6;
  const above = py - h - 4, below = py + 4, mid = py - h / 2;
  const ys = prefer === 'above' ? [above, below, mid] : [below, above, mid];
  let best = { x: 0, y: 0 }, bestScore = Infinity;
  for (const cy of ys) {
    for (const cx of [px + GAP, px - GAP - w]) {
      const x = clamp(cx, bounds.left, Math.max(bounds.left, bounds.right - w));
      const y = clamp(cy, bounds.top, Math.max(bounds.top, bounds.bottom - h));
      const r = { x, y, w, h };
      let score = 0;
      for (const p of placed) {
        if (r.x < p.x + p.w && r.x + r.w > p.x && r.y < p.y + p.h && r.y + r.h > p.y) score += 1e6;
      }
      score += pointsInside(r, traces);
      if (score < bestScore) { bestScore = score; best = { x, y }; }
    }
  }
  return best;
}
