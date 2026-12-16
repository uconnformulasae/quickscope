/**
 * How each channel shows on the video overlay. Kept per channel name, so a
 * setup carries over to every log with that channel.
 */
import type { OverlayChannel } from './videoOverlay';
import type { ChannelSample } from './xrk-parser';

export type OverlayStyle = 'number' | 'ring' | 'bar' | 'vbar' | 'center' | 'spark' | 'graph' | 'lights' | 'off';

export const OVERLAY_STYLES: { style: OverlayStyle; label: string; hint: string }[] = [
  { style: 'number', label: 'Number', hint: 'Plain readout' },
  { style: 'ring', label: 'Ring', hint: 'Fills around like a tach' },
  { style: 'bar', label: 'Bar', hint: 'Fills left to right' },
  { style: 'vbar', label: 'Vertical bar', hint: 'Fills bottom to top, like a pedal meter' },
  { style: 'center', label: 'Center-zero bar', hint: 'Grows either way from zero, for values that go negative' },
  { style: 'spark', label: 'Sparkline', hint: 'Value with its last few seconds as a line' },
  { style: 'graph', label: 'Mini graph', hint: 'Big value over a filled graph of the last 20 seconds' },
  { style: 'lights', label: 'Shift lights', hint: 'A row of lights, green to red, flashing at the limit' },
  { style: 'off', label: 'Off', hint: 'Hidden on the video, still on the graph' },
];

/** Styles that mark the highest value reached so far. */
export const PEAK_STYLES: ReadonlySet<OverlayStyle> = new Set(['ring', 'bar', 'vbar']);
/** Styles drawn between a minimum and maximum. */
export const RANGED_STYLES: ReadonlySet<OverlayStyle> = new Set(['ring', 'bar', 'vbar', 'center', 'spark', 'graph', 'lights']);

export interface OverlayChannelSetting {
  style: OverlayStyle;
  /** Shown instead of the channel name. Blank keeps the channel name. */
  name: string;
  /** Empty and full points. Null follows the log's lowest and highest values. */
  min: number | null;
  max: number | null;
  /** At or above this the value turns amber; null for never. */
  warn: number | null;
  /** At or above this the value turns red (shift lights flash); null for never. */
  crit: number | null;
  showPeak: boolean;
  /** Color on the video only, as `#rrggbb`. Null uses the chart's color. */
  color: string | null;
}

export type OverlaySettings = Record<string, OverlayChannelSetting>;

export const DEFAULT_OVERLAY_SETTING: OverlayChannelSetting = {
  style: 'number', name: '', min: null, max: null, warn: null, crit: null, showPeak: false, color: null,
};

const HEX_COLOR = /^#[0-9a-f]{6}$/i;

/** An overlay channel with its setup applied, ready to draw. */
export interface ShownOverlayChannel extends OverlayChannel {
  /** The channel's own name, which keys its settings. `label` is what is shown. */
  sourceName: string;
  style: Exclude<OverlayStyle, 'off'>;
  min: number;
  max: number;
  warn: number | null;
  crit: number | null;
  showPeak: boolean;
}

const STYLE_SET = new Set<string>(OVERLAY_STYLES.map((s) => s.style));

function finiteOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** A stored setting, or the default for anything malformed. */
export function sanitizeOverlaySetting(raw: unknown): OverlayChannelSetting {
  if (!raw || typeof raw !== 'object') return DEFAULT_OVERLAY_SETTING;
  const value = raw as Partial<Record<keyof OverlayChannelSetting, unknown>>;
  return {
    style: STYLE_SET.has(value.style as string) ? (value.style as OverlayStyle) : 'number',
    name: typeof value.name === 'string' ? value.name : '',
    min: finiteOrNull(value.min),
    max: finiteOrNull(value.max),
    warn: finiteOrNull(value.warn),
    crit: finiteOrNull(value.crit),
    showPeak: value.showPeak === true,
    color: typeof value.color === 'string' && HEX_COLOR.test(value.color) ? value.color.toLowerCase() : null,
  };
}

export function isDefaultSetting(setting: OverlayChannelSetting): boolean {
  return (Object.keys(DEFAULT_OVERLAY_SETTING) as (keyof OverlayChannelSetting)[])
    .every((key) => setting[key] === DEFAULT_OVERLAY_SETTING[key]);
}

export function settingFor(settings: OverlaySettings, sourceName: string): OverlayChannelSetting {
  return settings[sourceName] ?? DEFAULT_OVERLAY_SETTING;
}

/** Lowest and highest values in the log, or null when there are none. */
export function dataRange(samples: ChannelSample[]): { min: number; max: number } | null {
  let min = Infinity;
  let max = -Infinity;
  for (const { value } of samples) {
    if (!Number.isFinite(value)) continue;
    if (value < min) min = value;
    if (value > max) max = value;
  }
  return min <= max ? { min, max } : null;
}

/** How full a gauge is, 0 to 1. Values past either end stop at that end. */
export function ringFraction(value: number | null, min: number, max: number): number {
  if (value == null || !Number.isFinite(value)) return 0;
  // A flat channel (or bounds typed backwards) has no span to fill across.
  if (max <= min) return value >= max ? 1 : 0;
  return Math.min(1, Math.max(0, (value - min) / (max - min)));
}

export type Tone = 'normal' | 'warn' | 'crit';

export function toneFor(value: number | null, warn: number | null, crit: number | null): Tone {
  if (value == null || !Number.isFinite(value)) return 'normal';
  if (crit != null && value >= crit) return 'crit';
  if (warn != null && value >= warn) return 'warn';
  return 'normal';
}

export const TONE_COLORS: Record<Exclude<Tone, 'normal'>, string> = { warn: '#f59e0b', crit: '#ef4444' };

export function toneColor(tone: Tone, normal: string): string {
  return tone === 'normal' ? normal : TONE_COLORS[tone];
}

/**
 * Bounds a gauge draws between. A center-zero bar is symmetric about zero so
 * equal pushes either way look equal.
 */
export function gaugeBounds(
  style: OverlayStyle,
  samples: ChannelSample[],
  setting: Pick<OverlayChannelSetting, 'min' | 'max'>,
): { min: number; max: number } {
  const range = RANGED_STYLES.has(style) ? dataRange(samples) : null;
  if (style === 'center') {
    const reach = range ? Math.max(Math.abs(range.min), Math.abs(range.max)) : 0;
    return { min: setting.min ?? -reach, max: setting.max ?? reach };
  }
  return { min: setting.min ?? range?.min ?? 0, max: setting.max ?? range?.max ?? 0 };
}

export function applyOverlaySettings(channels: OverlayChannel[], settings: OverlaySettings): ShownOverlayChannel[] {
  return channels.flatMap((channel) => {
    const setting = settingFor(settings, channel.label);
    if (setting.style === 'off') return [];
    const { min, max } = gaugeBounds(setting.style, channel.samples, setting);
    return [{
      ...channel,
      sourceName: channel.label,
      label: setting.name.trim() || channel.label,
      color: setting.color ?? channel.color,
      style: setting.style,
      min,
      max,
      warn: setting.warn,
      crit: setting.crit,
      showPeak: setting.showPeak && PEAK_STYLES.has(setting.style),
    }];
  });
}
