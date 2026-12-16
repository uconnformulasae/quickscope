/** Painters for the overlay items that combine several channels. */
import type { LapWindow } from '../../lib/lap-compare';
import { itemKindDef, type OverlayItemKind } from '../../lib/overlayItems';
import {
  deltaSeconds,
  fastestLapIndex,
  formatLapTime,
  ggEnvelope,
  ggScale,
  ggTrail,
  lapProfile,
  lapStateAt,
  peakPowerKw,
  powerKw,
  sectorDurations,
  sectorEnds,
  steppedValueAt,
  trackIndexAt,
  valueAt,
  type LapProfile,
  type TrackShape,
} from '../../lib/overlayMath';
import { samplesBetween } from '../../lib/overlaySeries';
import { dataRange, gaugeBounds, ringFraction } from '../../lib/overlaySettings';
import type { OverlaySeries } from '../../lib/overlaySource';
import { formatOverlayValue } from '../../lib/videoOverlay';
import {
  BAD, GOOD, hBar, heatColor, NEUTRAL, notePainter, panel, text, TEXT, TEXT_DIM, tick, vBar, type Painter,
} from './paintKit';

export interface ItemPaintData {
  /** Slot key → its channel's data, or null when the log has no match or it hasn't loaded. */
  series: Record<string, OverlaySeries | null>;
  laps: LapWindow[];
  /** Track from GPS: 'loading' while fetching, null when the log has none. */
  track: TrackShape | null | 'loading';
}

const GG_TRAIL_MS = 1500;
const TRACE_WINDOW_MS = 5000;
const DELTA_FULL_SCALE_S = 2;

/** 0–1 position of a channel within the log's own range, with the range worked out once. */
function fractionOf(series: OverlaySeries): (tMs: number) => number {
  const { min, max } = gaugeBounds('bar', series.samples, { min: null, max: null });
  return (tMs) => ringFraction(valueAt(series.samples, tMs), min, max);
}

/** The painter for an item, or a note saying what it still needs. */
export function itemPainter(kind: OverlayItemKind, data: ItemPaintData): Painter {
  const def = itemKindDef(kind);
  const missing = def.slots.find((slot) => !slot.optional && !data.series[slot.key]);
  if (missing) return notePainter(def.label, `No ${missing.label.toLowerCase()} channel`);
  const s = (key: string) => data.series[key] ?? null;

  switch (kind) {
    case 'gg': return ggPainter(s('lat')!, s('long')!);
    case 'pedals': return pedalsPainter(s('throttle')!, s('brake')!);
    case 'inputTrace': return tracePainter(s('throttle')!, s('brake')!, s('steering'));
    case 'steering': return steeringPainter(s('steering')!);
    case 'gear': return gearPainter(s('gear')!);
    case 'trackMap':
      if (data.track === 'loading') return notePainter('Track map', 'Loading GPS…');
      if (!data.track) return notePainter('Track map', 'No GPS in this log');
      return trackPainter(data.track);
    case 'lapTimer':
      return data.laps.length ? lapTimerPainter(data.laps) : notePainter('Lap timer', 'No laps in this log');
    case 'delta':
      return data.laps.length > 1 ? deltaPainter(data.laps, s('speed')!) : notePainter('Delta', 'Needs two or more laps');
    case 'sectors':
      return data.laps.length ? sectorsPainter(data.laps, s('speed')!) : notePainter('Sectors', 'No laps in this log');
    case 'power': return powerPainter(s('voltage')!, s('current')!);
  }
}

function ggPainter(lat: OverlaySeries, long: OverlaySeries): Painter {
  // The log's biggest G sets how far the guide rings reach.
  const scale = ggScale(ggEnvelope(lat.samples, long.samples));
  return (ctx, width, height, tMs, isInside) => {
    panel(ctx, width, height);
    const cx = width / 2;
    const cy = height / 2;
    const radius = Math.min(width, height) * 0.42;
    const toX = (g: number) => cx + (g / scale) * radius;
    const toY = (g: number) => cy - (g / scale) * radius;

    ctx.lineWidth = 1;
    for (let g = 0.5; g <= scale + 1e-9; g += 0.5) {
      ctx.beginPath();
      ctx.arc(cx, cy, (g / scale) * radius, 0, Math.PI * 2);
      ctx.strokeStyle = Number.isInteger(g) ? 'rgba(255,255,255,0.3)' : 'rgba(255,255,255,0.12)';
      ctx.stroke();
      if (Number.isInteger(g)) {
        text(ctx, `${g}g`, cx + 2, toY(g) + radius * 0.06, { size: radius * 0.11, color: TEXT_DIM });
      }
    }
    tick(ctx, cx - radius, cy, cx + radius, cy, 1, 'rgba(255,255,255,0.2)');
    tick(ctx, cx, cy - radius, cx, cy + radius, 1, 'rgba(255,255,255,0.2)');

    if (!isInside) return;
    const trail = ggTrail(lat.samples, long.samples, tMs, GG_TRAIL_MS);
    for (let i = 1; i < trail.length; i++) {
      ctx.beginPath();
      ctx.moveTo(toX(trail[i - 1].lat), toY(trail[i - 1].long));
      ctx.lineTo(toX(trail[i].lat), toY(trail[i].long));
      ctx.strokeStyle = `rgba(56,189,248,${(i / trail.length) * 0.9})`;
      ctx.lineWidth = Math.max(1, radius * 0.03);
      ctx.stroke();
    }
    const x = valueAt(lat.samples, tMs);
    const y = valueAt(long.samples, tMs);
    if (x == null || y == null) return;
    ctx.beginPath();
    ctx.arc(toX(x), toY(y), radius * 0.07, 0, Math.PI * 2);
    ctx.fillStyle = '#38bdf8';
    ctx.fill();
    ctx.strokeStyle = TEXT;
    ctx.lineWidth = Math.max(1, radius * 0.02);
    ctx.stroke();
    text(ctx, `${Math.hypot(x, y).toFixed(2)} g`, width - width * 0.05, height * 0.92, {
      size: radius * 0.17, weight: 600, align: 'right',
    });
  };
}

function pedalsPainter(throttle: OverlaySeries, brake: OverlaySeries): Painter {
  const bars: [string, (tMs: number) => number, string][] = [['THR', fractionOf(throttle), GOOD], ['BRK', fractionOf(brake), BAD]];
  return (ctx, width, height, tMs, isInside) => {
    panel(ctx, width, height);
    const slot = width / 2;
    bars.forEach(([label, fractionAt, color], i) => {
      const filled = isInside ? fractionAt(tMs) : 0;
      const cx = slot * i + slot / 2;
      const barW = slot * 0.46;
      text(ctx, isInside ? `${Math.round(filled * 100)}%` : '—', cx, height * 0.08, { size: slot * 0.26, weight: 600, align: 'center', maxWidth: slot * 0.9 });
      vBar(ctx, cx - barW / 2, height * 0.16, barW, height * 0.7, filled, color);
      text(ctx, label, cx, height * 0.93, { size: slot * 0.24, color: TEXT_DIM, align: 'center' });
    });
  };
}

function tracePainter(throttle: OverlaySeries, brake: OverlaySeries, steering: OverlaySeries | null): Painter {
  const steerRange = steering ? dataRange(steering.samples) : null;
  const steerReach = steerRange ? Math.max(1, Math.abs(steerRange.min), Math.abs(steerRange.max)) : 1;
  const bounds = (series: OverlaySeries) => gaugeBounds('bar', series.samples, { min: null, max: null });
  const throttleBounds = bounds(throttle);
  const brakeBounds = bounds(brake);
  return (ctx, width, height, tMs, isInside) => {
    panel(ctx, width, height);
    const pad = height * 0.1;
    const left = pad;
    const right = width - pad;
    const top = pad;
    const bottom = height - pad;
    const from = tMs - TRACE_WINDOW_MS;
    const xAt = (t: number) => left + ((t - from) / TRACE_WINDOW_MS) * (right - left);
    tick(ctx, left, (top + bottom) / 2, right, (top + bottom) / 2, 1, 'rgba(255,255,255,0.12)');
    if (!isInside) return;

    const line = (series: OverlaySeries, color: string, yOf: (v: number) => number) => {
      const points = samplesBetween(series.samples, from, tMs);
      if (points.length < 2) return;
      ctx.beginPath();
      points.forEach((p, i) => (i === 0 ? ctx.moveTo(xAt(p.timestamp), yOf(p.value)) : ctx.lineTo(xAt(p.timestamp), yOf(p.value))));
      ctx.strokeStyle = color;
      ctx.lineWidth = Math.max(1.2, height * 0.03);
      ctx.lineJoin = 'round';
      ctx.stroke();
    };
    const ranged = ({ min, max }: { min: number; max: number }) => (v: number) => bottom - ringFraction(v, min, max) * (bottom - top);
    if (steering) line(steering, 'rgba(255,255,255,0.8)', (v) => (top + bottom) / 2 - (v / steerReach) * ((bottom - top) / 2));
    line(brake, BAD, ranged(brakeBounds));
    line(throttle, GOOD, ranged(throttleBounds));
  };
}

function steeringPainter(steering: OverlaySeries): Painter {
  return (ctx, width, height, tMs, isInside) => {
    panel(ctx, width, height);
    const angle = isInside ? valueAt(steering.samples, tMs) : null;
    const cx = width / 2;
    const cy = height * 0.45;
    const radius = Math.min(width, height) * 0.33;
    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate(((angle ?? 0) * Math.PI) / 180);
    ctx.lineWidth = radius * 0.16;
    ctx.strokeStyle = 'rgba(255,255,255,0.85)';
    ctx.beginPath();
    ctx.arc(0, 0, radius, 0, Math.PI * 2);
    ctx.stroke();
    ctx.lineWidth = radius * 0.12;
    for (const spoke of [Math.PI / 2, Math.PI * 1.1, Math.PI * 1.9]) {
      tick(ctx, 0, 0, Math.cos(spoke) * radius, Math.sin(spoke) * radius, radius * 0.12, 'rgba(255,255,255,0.6)');
    }
    tick(ctx, 0, -radius - radius * 0.08, 0, -radius + radius * 0.08, radius * 0.2, BAD);
    ctx.restore();
    text(ctx, angle == null ? '—' : `${Math.round(angle)}°`, cx, height * 0.9, { size: height * 0.13, weight: 600, align: 'center' });
  };
}

function gearPainter(gear: OverlaySeries): Painter {
  return (ctx, width, height, tMs, isInside) => {
    panel(ctx, width, height);
    const value = isInside ? steppedValueAt(gear.samples, tMs) : null;
    const rounded = value == null ? null : Math.round(value);
    const label = rounded == null ? '—' : rounded === 0 ? 'N' : rounded < 0 ? 'R' : String(rounded);
    text(ctx, 'GEAR', width / 2, height * 0.14, { size: height * 0.12, color: TEXT_DIM, align: 'center' });
    text(ctx, label, width / 2, height * 0.6, { size: height * 0.62, weight: 700, align: 'center', maxWidth: width * 0.9 });
  };
}

function trackPainter(track: TrackShape): Painter {
  const speedRange = track.speeds ? dataRange(Array.from(track.speeds, (value, i) => ({ timestamp: i, value }))) : null;
  let cache: { canvas: HTMLCanvasElement; width: number; height: number; ratio: number } | null = null;

  const layout = (width: number, height: number) => {
    const pad = Math.min(width, height) * 0.1;
    const span = Math.min(width, height) - 2 * pad;
    const offsetX = (width - span) / 2;
    const offsetY = (height - span) / 2;
    return { at: (i: number) => [offsetX + track.xs[i] * span, offsetY + track.ys[i] * span] as const, span };
  };

  // The colored line only changes with size, so it's drawn once offscreen.
  const background = (width: number, height: number): HTMLCanvasElement | null => {
    const ratio = window.devicePixelRatio || 1;
    if (cache && cache.width === width && cache.height === height && cache.ratio === ratio) return cache.canvas;
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.scale(ratio, ratio);
    panel(ctx, width, height);
    const { at, span } = layout(width, height);
    ctx.lineWidth = Math.max(1.5, span * 0.02);
    ctx.lineCap = 'round';
    for (let i = 1; i < track.xs.length; i++) {
      const [x1, y1] = at(i - 1);
      const [x2, y2] = at(i);
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.strokeStyle = track.speeds && speedRange
        ? heatColor(ringFraction(track.speeds[i], speedRange.min, speedRange.max))
        : 'rgba(255,255,255,0.7)';
      ctx.stroke();
    }
    cache = { canvas, width, height, ratio };
    return canvas;
  };

  return (ctx, width, height, tMs, isInside) => {
    const drawn = background(width, height);
    if (drawn) ctx.drawImage(drawn, 0, 0, width, height);
    else panel(ctx, width, height);
    if (!isInside) return;
    const { at, span } = layout(width, height);
    const [x, y] = at(trackIndexAt(track, tMs));
    ctx.beginPath();
    ctx.arc(x, y, Math.max(3, span * 0.04), 0, Math.PI * 2);
    ctx.fillStyle = TEXT;
    ctx.fill();
    ctx.strokeStyle = '#000';
    ctx.lineWidth = Math.max(1, span * 0.01);
    ctx.stroke();
  };
}

function lapTimerPainter(laps: LapWindow[]): Painter {
  return (ctx, width, height, tMs, isInside) => {
    panel(ctx, width, height);
    if (!isInside) {
      text(ctx, '—', width / 2, height / 2, { size: height * 0.4, align: 'center' });
      return;
    }
    const state = lapStateAt(laps, tMs);
    const pad = height * 0.1;
    const heading = state.phase === 'lap' ? `LAP ${state.lapNumber}/${state.totalLaps}` : state.phase === 'out' ? 'OUT LAP' : 'IN LAP';
    text(ctx, heading, pad, height * 0.18, { size: height * 0.17, color: TEXT_DIM, weight: 600 });
    text(ctx, formatLapTime(state.elapsedMs), pad, height * 0.5, { size: height * 0.36, weight: 700, maxWidth: width - 2 * pad });
    const isBest = state.lastMs != null && state.lastMs === state.bestMs;
    text(ctx, `Last ${formatLapTime(state.lastMs)}`, pad, height * 0.83, {
      size: height * 0.15, color: isBest ? '#c084fc' : TEXT_DIM, maxWidth: width / 2 - pad,
    });
    text(ctx, `Best ${formatLapTime(state.bestMs)}`, width - pad, height * 0.83, {
      size: height * 0.15, color: '#c084fc', align: 'right', maxWidth: width / 2 - pad,
    });
  };
}

function lapProfiles(laps: LapWindow[], speed: OverlaySeries): { profiles: LapProfile[]; reference: LapProfile | null; referenceLap: LapWindow | null } {
  const profiles = laps.map((lap) => lapProfile(speed.samples, lap));
  const best = fastestLapIndex(laps);
  return { profiles, reference: best >= 0 ? profiles[best] : null, referenceLap: best >= 0 ? laps[best] : null };
}

function deltaPainter(laps: LapWindow[], speed: OverlaySeries): Painter {
  const { profiles, reference, referenceLap } = lapProfiles(laps, speed);
  return (ctx, width, height, tMs, isInside) => {
    panel(ctx, width, height);
    const pad = height * 0.12;
    const state = isInside ? lapStateAt(laps, tMs) : null;
    const delta = state && state.phase === 'lap' && reference && state.lapIndex !== referenceLap?.index
      ? deltaSeconds(profiles[state.lapIndex], state.elapsedMs, reference)
      : null;
    const color = delta == null ? TEXT : delta > 0 ? BAD : GOOD;
    const label = state?.lapIndex === referenceLap?.index && state?.phase === 'lap' ? 'best lap' : `vs lap ${referenceLap?.lapNumber ?? '—'}`;
    text(ctx, delta == null ? '—' : `${delta > 0 ? '+' : ''}${delta.toFixed(2)}`, pad, height * 0.3, { size: height * 0.38, weight: 700, color });
    text(ctx, label, width - pad, height * 0.3, { size: height * 0.2, color: TEXT_DIM, align: 'right' });
    const barY = height * 0.62;
    const barH = height * 0.22;
    const toFraction = (s: number) => 0.5 + Math.max(-1, Math.min(1, s / DELTA_FULL_SCALE_S)) / 2;
    hBar(ctx, pad, barY, width - 2 * pad, barH, 0.5, delta == null ? 0.5 : toFraction(delta), color);
    tick(ctx, width / 2, barY - barH * 0.3, width / 2, barY + barH * 1.3, Math.max(1, height * 0.03), TEXT_DIM);
  };
}

function sectorsPainter(laps: LapWindow[], speed: OverlaySeries): Painter {
  const { profiles, reference } = lapProfiles(laps, speed);
  const referenceSectors = reference ? sectorDurations(sectorEnds(reference)) : null;
  const lapSectors = profiles.map((profile) => sectorEnds(profile));
  return (ctx, width, height, tMs, isInside) => {
    panel(ctx, width, height);
    const state = isInside ? lapStateAt(laps, tMs) : null;
    const ends = state && state.phase === 'lap' ? lapSectors[state.lapIndex] : null;
    const cell = width / 3;
    for (let i = 0; i < 3; i++) {
      const cx = cell * i + cell / 2;
      text(ctx, `S${i + 1}`, cx, height * 0.22, { size: height * 0.2, color: TEXT_DIM, align: 'center' });
      if (!ends || !state) {
        text(ctx, '—', cx, height * 0.62, { size: height * 0.3, align: 'center' });
        continue;
      }
      const start = i === 0 ? 0 : ends[i - 1];
      if (state.elapsedMs < start) {
        text(ctx, '—', cx, height * 0.62, { size: height * 0.3, align: 'center', color: NEUTRAL });
      } else if (state.elapsedMs < ends[i]) {
        text(ctx, formatLapTime(state.elapsedMs - start), cx, height * 0.62, { size: height * 0.28, weight: 600, align: 'center', maxWidth: cell * 0.9 });
      } else {
        const duration = ends[i] - start;
        const diff = referenceSectors ? (duration - referenceSectors[i]) / 1000 : null;
        const color = diff == null || Math.abs(diff) < 0.005 ? '#c084fc' : diff > 0 ? BAD : GOOD;
        const shown = diff == null || Math.abs(diff) < 0.005 ? formatLapTime(duration) : `${diff > 0 ? '+' : ''}${diff.toFixed(2)}`;
        text(ctx, shown, cx, height * 0.62, { size: height * 0.28, weight: 600, align: 'center', color, maxWidth: cell * 0.9 });
      }
    }
  };
}

function powerPainter(voltage: OverlaySeries, current: OverlaySeries): Painter {
  const peak = peakPowerKw(voltage.samples, current.samples) || 1;
  return (ctx, width, height, tMs, isInside) => {
    panel(ctx, width, height);
    const kw = isInside ? powerKw(valueAt(voltage.samples, tMs), valueAt(current.samples, tMs)) : null;
    const pad = height * 0.12;
    const color = kw != null && kw < 0 ? '#38bdf8' : GOOD;
    text(ctx, 'POWER', pad, height * 0.3, { size: height * 0.2, color: TEXT_DIM });
    text(ctx, kw == null ? '—' : `${formatOverlayValue(kw)} kW`, width - pad, height * 0.3, { size: height * 0.3, weight: 600, align: 'right' });
    const barY = height * 0.6;
    const barH = height * 0.24;
    const at = kw == null ? 0.5 : 0.5 + Math.max(-1, Math.min(1, kw / peak)) / 2;
    hBar(ctx, pad, barY, width - 2 * pad, barH, 0.5, at, color);
    tick(ctx, width / 2, barY - barH * 0.3, width / 2, barY + barH * 1.3, Math.max(1, height * 0.03), TEXT_DIM);
    text(ctx, 'regen', pad, height * 0.94, { size: height * 0.13, color: TEXT_DIM });
    text(ctx, 'drive', width - pad, height * 0.94, { size: height * 0.13, color: TEXT_DIM, align: 'right' });
  };
}
