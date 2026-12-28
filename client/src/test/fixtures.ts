import { vi } from 'vitest';
import type { ChannelDef, ChannelSample, XRKSession } from '../lib/xrk-parser';

export function makeChannel(index: number, shortName: string, overrides: Partial<ChannelDef> = {}): ChannelDef {
  return {
    index,
    shortName,
    longName: shortName,
    sampleRateRaw: 1_000_000,
    sampleRateHz: 1,
    units: '',
    color: '#ff0000',
    fileSampleCount: 3,
    ...overrides,
  };
}

/** Samples at 0, 1000, 2000 ... ms. */
export function makeSamples(values: number[], stepMs = 1000): ChannelSample[] {
  return values.map((value, i) => ({ timestamp: i * stepMs, value }));
}

export const ramp = (n: number, dtMs = 10): ChannelSample[] =>
  Array.from({ length: n }, (_, i) => ({ timestamp: i * dtMs, value: i }));

export function makeSession(overrides: Partial<XRKSession> = {}): XRKSession {
  return {
    metadata: {
      vehicle: 'CT16-EV',
      driver: 'Driver A',
      date: '19/10/2026',
      time: '14:05:00',
      venue: 'Lot',
      championship: 'FSAE',
      sessionType: 'Test',
    },
    channels: new Map(),
    samples: new Map(),
    lapMarkers: [],
    lapSource: 'none',
    durationMs: 2000,
    totalSamples: 0,
    logStartMs: null,
    ...overrides,
  };
}

/** A loaded session holding these channels at 100 Hz; duration and sample count follow from the samples. */
export function sessionWithChannels(channels: Record<number, { name: string; samples: ChannelSample[] }>): XRKSession {
  const entries = Object.entries(channels).map(([id, ch]) => [Number(id), ch] as const);
  return makeSession({
    channels: new Map(entries.map(([index, ch]) => [
      index, makeChannel(index, ch.name, { sampleRateRaw: 10_000, sampleRateHz: 100, fileSampleCount: ch.samples.length }),
    ])),
    samples: new Map(entries.map(([index, ch]) => [index, ch.samples])),
    durationMs: Math.max(0, ...entries.map(([, ch]) => ch.samples.at(-1)?.timestamp ?? 0)),
    totalSamples: entries.reduce((n, [, ch]) => n + ch.samples.length, 0),
  });
}

/** Give every element the same fake box (jsdom reports 0x0 by default). */
export function fakeLayout({ width, height, scrollHeight }: { width: number; height: number; scrollHeight?: number }) {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
    x: 0, y: 0, top: 0, left: 0, width, height, right: width, bottom: height, toJSON: () => ({}),
  } as DOMRect);
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(width);
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(height);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(height);
  vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(scrollHeight ?? height);
}
