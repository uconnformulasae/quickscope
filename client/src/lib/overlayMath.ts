/** Calculations behind the overlay items. Pure, so they can be checked without a canvas. */
import { interpolateValue } from './chart-utils';
import type { LapWindow } from './lap-compare';
import { indexAtOrBefore, samplesBetween } from './overlaySeries';
import type { ChannelSample } from './xrk-parser';

// ─── G-G diagram ─────────────────────────────────────────────────────────────

export interface GPoint {
  lat: number;
  long: number;
}

/**
 * The most G reached in each direction, as `bins` radii going round from
 * straight right (+lateral) counter-clockwise. Drawn as the car's grip shape.
 */
export function ggEnvelope(lat: ChannelSample[], long: ChannelSample[], bins = 36): Float64Array {
  const radii = new Float64Array(bins);
  if (long.length === 0) return radii;
  for (const sample of lat) {
    const y = interpolateValue(long, sample.timestamp);
    const x = sample.value;
    if (y == null || !Number.isFinite(x) || !Number.isFinite(y)) continue;
    const angle = Math.atan2(y, x);
    const bin = Math.floor(((angle + 2 * Math.PI) % (2 * Math.PI)) / (2 * Math.PI) * bins) % bins;
    radii[bin] = Math.max(radii[bin], Math.hypot(x, y));
  }
  return radii;
}

/** G points over the last `windowMs`, oldest first, ending at `tMs`. */
export function ggTrail(lat: ChannelSample[], long: ChannelSample[], tMs: number, windowMs: number): GPoint[] {
  const points: GPoint[] = [];
  for (const sample of samplesBetween(lat, tMs - windowMs, tMs)) {
    const y = interpolateValue(long, sample.timestamp);
    if (y != null && Number.isFinite(sample.value) && Number.isFinite(y)) points.push({ lat: sample.value, long: y });
  }
  return points;
}

/** Guide-ring scale: the next half-g above the biggest G in the log, at least 1.5 g. */
export function ggScale(envelope: Float64Array): number {
  const peak = envelope.reduce((max, r) => Math.max(max, r), 0);
  return Math.max(1.5, Math.ceil(peak * 2) / 2);
}

// ─── Laps ────────────────────────────────────────────────────────────────────

export interface LapState {
  phase: 'out' | 'lap' | 'in';
  /** Index into the lap windows, or -1 outside timed laps. */
  lapIndex: number;
  lapNumber: number | null;
  totalLaps: number;
  /** Time into the current lap (or into the out/in lap). */
  elapsedMs: number;
  lastMs: number | null;
  /** Fastest lap finished by `tMs`. */
  bestMs: number | null;
}

export function lapStateAt(laps: LapWindow[], tMs: number): LapState {
  const finished = laps.filter((lap) => lap.endMs <= tMs);
  const bestMs = finished.length ? Math.min(...finished.map((lap) => lap.durationMs)) : null;
  const lastMs = finished.length ? finished[finished.length - 1].durationMs : null;
  const base = { totalLaps: laps.length, lastMs, bestMs };
  if (laps.length === 0 || tMs < laps[0].startMs) {
    return { ...base, phase: 'out', lapIndex: -1, lapNumber: null, elapsedMs: Math.max(0, tMs) };
  }
  const current = laps.find((lap) => tMs >= lap.startMs && tMs < lap.endMs);
  if (!current) {
    const lastLap = laps[laps.length - 1];
    return { ...base, phase: 'in', lapIndex: -1, lapNumber: null, elapsedMs: tMs - lastLap.endMs };
  }
  return { ...base, phase: 'lap', lapIndex: current.index, lapNumber: current.lapNumber, elapsedMs: tMs - current.startMs };
}

/** `1:23.45`, or `23.45` under a minute. */
export function formatLapTime(ms: number | null): string {
  if (ms == null || !Number.isFinite(ms)) return '—';
  const totalHundredths = Math.round(Math.abs(ms) / 10);
  const minutes = Math.floor(totalHundredths / 6000);
  const seconds = ((totalHundredths % 6000) / 100).toFixed(2);
  const sign = ms < 0 ? '-' : '';
  return minutes ? `${sign}${minutes}:${seconds.padStart(5, '0')}` : `${sign}${seconds}`;
}

// ─── Distance along a lap (delta and sectors) ────────────────────────────────

/** Time into the lap against distance covered, from a speed channel. Any speed unit works; both laps use the same one. */
export interface LapProfile {
  timesMs: Float64Array;
  distance: Float64Array;
  total: number;
}

export function lapProfile(speed: ChannelSample[], lap: LapWindow): LapProfile {
  const inLap = samplesBetween(speed, lap.startMs, lap.endMs);
  const timesMs = new Float64Array(inLap.length);
  const distance = new Float64Array(inLap.length);
  let covered = 0;
  for (let i = 0; i < inLap.length; i++) {
    if (i > 0) {
      const dt = inLap[i].timestamp - inLap[i - 1].timestamp;
      const avg = (Math.max(0, inLap[i].value) + Math.max(0, inLap[i - 1].value)) / 2;
      if (Number.isFinite(avg)) covered += avg * dt;
    }
    timesMs[i] = inLap[i].timestamp - lap.startMs;
    distance[i] = covered;
  }
  return { timesMs, distance, total: covered };
}

/** Linear interpolation of `ys` at `x`, where `xs` is ascending. */
function interpolateAt(xs: Float64Array, ys: Float64Array, x: number): number | null {
  const n = xs.length;
  if (n === 0) return null;
  if (x <= xs[0]) return ys[0];
  if (x >= xs[n - 1]) return ys[n - 1];
  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (xs[mid] <= x) lo = mid;
    else hi = mid;
  }
  const span = xs[hi] - xs[lo];
  return span > 0 ? ys[lo] + ((x - xs[lo]) / span) * (ys[hi] - ys[lo]) : ys[lo];
}

/** Distance covered `elapsedMs` into a lap. */
export function distanceAt(profile: LapProfile, elapsedMs: number): number | null {
  return interpolateAt(profile.timesMs, profile.distance, elapsedMs);
}

/** Time into a lap when it had covered `distance`. */
export function timeAtDistance(profile: LapProfile, distance: number): number | null {
  return interpolateAt(profile.distance, profile.timesMs, distance);
}

/** Index of the fastest lap, or -1 with no laps. */
export function fastestLapIndex(laps: LapWindow[]): number {
  if (laps.length === 0) return -1;
  return laps.reduce((best, lap) => (lap.durationMs < laps[best].durationMs ? lap.index : best), laps[0].index);
}

/**
 * Seconds behind (positive) or ahead of the reference lap at the same
 * distance into the lap. Distances are scaled by lap length, so a slightly
 * different line doesn't read as time.
 */
export function deltaSeconds(current: LapProfile, elapsedMs: number, reference: LapProfile): number | null {
  if (current.total <= 0 || reference.total <= 0) return null;
  const covered = distanceAt(current, elapsedMs);
  if (covered == null) return null;
  const refTime = timeAtDistance(reference, (covered / current.total) * reference.total);
  return refTime == null ? null : (elapsedMs - refTime) / 1000;
}

/** Times at which each of `count` equal-distance sectors ended, in ms into the lap. */
export function sectorEnds(profile: LapProfile, count = 3): number[] {
  const ends: number[] = [];
  for (let i = 1; i <= count; i++) {
    const time = timeAtDistance(profile, (profile.total * i) / count);
    ends.push(time ?? 0);
  }
  return ends;
}

/** Sector durations from their end times. */
export function sectorDurations(ends: number[]): number[] {
  return ends.map((end, i) => end - (i === 0 ? 0 : ends[i - 1]));
}

// ─── Track map ───────────────────────────────────────────────────────────────

export interface TrackShape {
  /** Points scaled into a unit square (y down), aspect kept. */
  xs: Float64Array;
  ys: Float64Array;
  timesMs: Float64Array;
  speeds: Float64Array | null;
}

/** Projects GPS onto a flat unit square. Zero and out-of-range fixes are dropped. */
export function trackShape(
  gps: { timestamps: number[]; lat: number[]; lon: number[]; speed: number[] | null },
  maxPoints = 2500,
): TrackShape | null {
  const keep: number[] = [];
  for (let i = 0; i < gps.lat.length; i++) {
    const la = gps.lat[i];
    const lo = gps.lon[i];
    if (la !== 0 && lo !== 0 && Math.abs(la) < 90 && Math.abs(lo) < 180 && Number.isFinite(la) && Number.isFinite(lo)) keep.push(i);
  }
  if (keep.length < 2) return null;
  const step = Math.max(1, Math.ceil(keep.length / maxPoints));
  const picked = keep.filter((_, i) => i % step === 0);
  const midLat = picked.reduce((sum, i) => sum + gps.lat[i], 0) / picked.length;
  const lonScale = Math.cos((midLat * Math.PI) / 180);
  const rawX = picked.map((i) => gps.lon[i] * lonScale);
  const rawY = picked.map((i) => -gps.lat[i]);
  const minX = Math.min(...rawX);
  const minY = Math.min(...rawY);
  const span = Math.max(Math.max(...rawX) - minX, Math.max(...rawY) - minY) || 1;
  const xs = new Float64Array(picked.length);
  const ys = new Float64Array(picked.length);
  const timesMs = new Float64Array(picked.length);
  const speeds = gps.speed ? new Float64Array(picked.length) : null;
  picked.forEach((src, i) => {
    xs[i] = (rawX[i] - minX) / span;
    ys[i] = (rawY[i] - minY) / span;
    timesMs[i] = gps.timestamps[src];
    if (speeds && gps.speed) speeds[i] = gps.speed[src];
  });
  return { xs, ys, timesMs, speeds };
}

/** Index of the last track point at or before `tMs`. */
export function trackIndexAt(shape: TrackShape, tMs: number): number {
  let lo = 0;
  let hi = shape.timesMs.length - 1;
  let found = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (shape.timesMs[mid] <= tMs) {
      found = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return found;
}

// ─── Power ───────────────────────────────────────────────────────────────────

export function powerKw(voltage: number | null, current: number | null): number | null {
  if (voltage == null || current == null || !Number.isFinite(voltage) || !Number.isFinite(current)) return null;
  return (voltage * current) / 1000;
}

/** Largest |power| in the log, for the bar's full scale. */
export function peakPowerKw(voltage: ChannelSample[], current: ChannelSample[]): number {
  let peak = 0;
  for (const sample of current) {
    const kw = powerKw(interpolateValue(voltage, sample.timestamp), sample.value);
    if (kw != null) peak = Math.max(peak, Math.abs(kw));
  }
  return peak;
}

/** Value of a channel at `tMs`, or null when the channel is missing. */
export function valueAt(samples: ChannelSample[] | null | undefined, tMs: number): number | null {
  if (!samples || samples.length === 0) return null;
  return interpolateValue(samples, tMs);
}

/** Last recorded value at or before `tMs`, without blending (for on/off and gear). */
export function steppedValueAt(samples: ChannelSample[] | null | undefined, tMs: number): number | null {
  if (!samples || samples.length === 0) return null;
  const i = indexAtOrBefore(samples, tMs);
  return i < 0 ? samples[0].value : samples[i].value;
}
