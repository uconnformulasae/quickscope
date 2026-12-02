/**
 * The client's session data model (channels, samples, laps, metadata) and the
 * stats and time-formatting helpers that work on it. The backend parses the
 * XRK files; this file only holds what it returns.
 */

export interface ChannelDef {
  index: number;
  shortName: string;
  longName: string;
  sampleRateRaw: number; // period in microseconds (e.g. 20000 = 50Hz)
  sampleRateHz: number;  // actual Hz
  units: string;
  color: string;
  fileSampleCount?: number; // total samples in file (from backend), used to distinguish "not loaded" from "no data"
}

export interface ChannelSample {
  timestamp: number; // milliseconds
  value: number;
}

/** A channel as parallel columns: how the backend sends samples and how
 *  formulas and Python scripts take them. */
export interface ChannelData {
  timestamps: number[];
  values: number[];
}

export function toSamples(d: ChannelData): ChannelSample[] {
  return d.timestamps.map((t, i) => ({ timestamp: t, value: d.values[i] }));
}

export function toColumns(samples: ChannelSample[]): ChannelData {
  const timestamps = new Array<number>(samples.length);
  const values = new Array<number>(samples.length);
  for (let i = 0; i < samples.length; i++) {
    timestamps[i] = samples[i].timestamp;
    values[i] = samples[i].value;
  }
  return { timestamps, values };
}

export type LapSource = 'device' | 'gps_auto' | 'beacon_auto' | 'none';

export interface LapMarker {
  timestamp: number;
  lapNumber: number;
}

export interface SessionMetadata {
  vehicle: string;
  driver: string;
  date: string;
  time: string;
  venue: string;
  championship: string;
  sessionType: string;
}

export interface XRKSession {
  metadata: SessionMetadata;
  channels: Map<number, ChannelDef>;
  samples: Map<number, ChannelSample[]>;
  lapMarkers: LapMarker[];
  lapSource: LapSource;
  durationMs: number;
  totalSamples: number;
  /** Epoch ms at log start, for wall-clock chart labels. Null when unknown. */
  logStartMs: number | null;
}

export interface ParseProgress {
  stage: string;
  percent: number;
}

export interface ChannelStats {
  min: number;
  max: number;
  mean: number;
  stdDev: number;
  count: number;
  minTimestamp: number; // ms — timestamp of the minimum value sample
  maxTimestamp: number; // ms — timestamp of the maximum value sample
}

export function computeStats(samples: ChannelSample[]): ChannelStats {
  if (samples.length === 0) return { min: 0, max: 0, mean: 0, stdDev: 0, count: 0, minTimestamp: 0, maxTimestamp: 0 };
  let min = Infinity, max = -Infinity, sum = 0, count = 0;
  let minTimestamp = 0, maxTimestamp = 0;
  for (const s of samples) {
    if (!isFinite(s.value)) continue;
    if (s.value < min) { min = s.value; minTimestamp = s.timestamp; }
    if (s.value > max) { max = s.value; maxTimestamp = s.timestamp; }
    sum += s.value;
    count++;
  }
  if (count === 0) return { min: 0, max: 0, mean: 0, stdDev: 0, count: 0, minTimestamp: 0, maxTimestamp: 0 };
  const mean = sum / count;
  let variance = 0;
  for (const s of samples) {
    if (!isFinite(s.value)) continue;
    variance += (s.value - mean) ** 2;
  }
  return { min, max, mean, stdDev: Math.sqrt(variance / (count > 1 ? count - 1 : 1)), count, minTimestamp, maxTimestamp };
}

export function formatTime(milliseconds: number): string {
  const sign = milliseconds < 0 ? '-' : '';
  const totalMs = Math.round(Math.abs(milliseconds));
  const totalSeconds = Math.floor(totalMs / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  const millis = totalMs % 1000;
  return `${sign}${minutes.toString().padStart(2, '0')}:${seconds.toString().padStart(2, '0')}.${millis.toString().padStart(3, '0')}`;
}

export function formatLapTime(seconds: number): string {
  const sign = seconds < 0 ? '-' : '';
  const totalSec = Math.abs(seconds);
  const roundedMs = Math.round(totalSec * 1000);
  const totalSeconds = Math.floor(roundedMs / 1000);
  const mins = Math.floor(totalSeconds / 60);
  const secs = (roundedMs % 60000) / 1000;
  return `${sign}${mins}:${secs.toFixed(3).padStart(6, '0')}`;
}
