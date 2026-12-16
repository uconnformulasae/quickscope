/** Time lookups over channel samples (timestamps in ms, ascending), fast enough to run every video frame. */
import type { ChannelSample } from './xrk-parser';

/** Index of the last sample at or before `tMs`, or -1 when `tMs` is before the first. */
export function indexAtOrBefore(samples: ChannelSample[], tMs: number): number {
  let lo = 0;
  let hi = samples.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (samples[mid].timestamp <= tMs) {
      found = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return found;
}

/** Samples with `fromMs <= timestamp <= toMs`. Returns a view-sized copy, not the whole array. */
export function samplesBetween(samples: ChannelSample[], fromMs: number, toMs: number): ChannelSample[] {
  if (samples.length === 0 || toMs < fromMs) return [];
  const start = indexAtOrBefore(samples, fromMs - 1e-9) + 1;
  const end = indexAtOrBefore(samples, toMs);
  return end < start ? [] : samples.slice(start, end + 1);
}

/** Running maximum, so "highest so far" is one lookup per frame. Non-finite values are skipped. */
export function prefixMax(samples: ChannelSample[]): Float64Array {
  const out = new Float64Array(samples.length);
  let peak = -Infinity;
  for (let i = 0; i < samples.length; i++) {
    const value = samples[i].value;
    if (Number.isFinite(value) && value > peak) peak = value;
    out[i] = peak;
  }
  return out;
}

/** Highest value from the log start up to `tMs`, or null before the first sample. */
export function peakUpTo(samples: ChannelSample[], peaks: Float64Array, tMs: number): number | null {
  const i = indexAtOrBefore(samples, tMs);
  if (i < 0) return null;
  const peak = peaks[i];
  return Number.isFinite(peak) ? peak : null;
}
