import { describe, expect, it } from 'vitest';
import type { LapWindow } from './lap-compare';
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
  trackIndexAt,
  trackShape,
} from './overlayMath';
import type { ChannelSample } from './xrk-parser';

const series = (pairs: [number, number][]): ChannelSample[] => pairs.map(([timestamp, value]) => ({ timestamp, value }));

describe('G-G', () => {
  it('records the biggest G in each direction', () => {
    const lat = series([[0, 1], [10, -2], [20, 0]]);
    const long = series([[0, 0], [10, 0], [20, 1.2]]);

    const envelope = ggEnvelope(lat, long, 4);

    expect(envelope[0]).toBeCloseTo(1);
    expect(envelope[1]).toBeCloseTo(1.2);
    expect(envelope[2]).toBeCloseTo(2);
    expect(envelope[3]).toBe(0);
  });

  it('rounds the scale up to the next half g, never below 1.5', () => {
    expect(ggScale(new Float64Array([0.4]))).toBe(1.5);
    expect(ggScale(new Float64Array([1.7]))).toBe(2);
  });

  it('trails only the requested window', () => {
    const lat = series([[0, 1], [500, 2], [1000, 3]]);
    const long = series([[0, 0], [1000, 0]]);

    expect(ggTrail(lat, long, 1000, 600).map((p) => p.lat)).toEqual([2, 3]);
  });
});

const laps: LapWindow[] = [
  { index: 0, lapNumber: 1, startMs: 1000, endMs: 61000, durationMs: 60000 },
  { index: 1, lapNumber: 2, startMs: 61000, endMs: 116000, durationMs: 55000 },
];

describe('lapStateAt', () => {
  it('reports the out lap before the first marker', () => {
    expect(lapStateAt(laps, 500)).toMatchObject({ phase: 'out', lapNumber: null, elapsedMs: 500 });
  });

  it('tracks the running lap, last and best', () => {
    expect(lapStateAt(laps, 70000)).toMatchObject({
      phase: 'lap', lapIndex: 1, lapNumber: 2, elapsedMs: 9000, lastMs: 60000, bestMs: 60000,
    });
  });

  it('reports the in lap after the last marker', () => {
    expect(lapStateAt(laps, 120000)).toMatchObject({ phase: 'in', elapsedMs: 4000, lastMs: 55000, bestMs: 55000 });
  });

  it('handles a log without laps', () => {
    expect(lapStateAt([], 3000)).toMatchObject({ phase: 'out', totalLaps: 0, bestMs: null });
  });
});

describe('formatLapTime', () => {
  it.each([
    [83456, '1:23.46'],
    [9050, '9.05'],
    [-1500, '-1.50'],
    [null, '—'],
  ])('%s → %s', (ms, text) => {
    expect(formatLapTime(ms)).toBe(text);
  });
});

describe('delta and sectors', () => {
  const steady = (speed: number, lap: LapWindow) =>
    lapProfile(series(Array.from({ length: 61 }, (_, i): [number, number] => [lap.startMs + (i * lap.durationMs) / 60, speed])), lap);

  it('integrates speed into distance', () => {
    const profile = steady(2, laps[0]);

    expect(profile.total).toBeCloseTo(120000);
  });

  it('shows the time lost to the reference at the same point on track', () => {
    const reference = steady(2, laps[1]);
    const current = steady(2, laps[0]);

    expect(deltaSeconds(current, 30000, reference)).toBeCloseTo(30 - 27.5);
  });

  it('splits a steady lap into equal sectors', () => {
    const profile = steady(1, laps[0]);

    expect(sectorDurations(sectorEnds(profile, 3)).map((ms) => Math.round(ms))).toEqual([20000, 20000, 20000]);
  });

  it('picks the fastest lap', () => {
    expect(fastestLapIndex(laps)).toBe(1);
    expect(fastestLapIndex([])).toBe(-1);
  });
});

describe('trackShape', () => {
  it('fits the track in a unit square and drops empty fixes', () => {
    const shape = trackShape({ timestamps: [0, 1, 2, 3], lat: [0, 41, 41.001, 41.001], lon: [0, -72, -72, -71.999], speed: null });

    expect(shape?.xs.length).toBe(3);
    expect(Math.max(...shape!.ys)).toBeCloseTo(1);
    expect(trackIndexAt(shape!, 2.5)).toBe(1);
  });

  it('returns null without enough fixes', () => {
    expect(trackShape({ timestamps: [0], lat: [41], lon: [-72], speed: null })).toBeNull();
  });
});

describe('power', () => {
  it('computes power and its peak in kW', () => {
    expect(powerKw(400, -50)).toBe(-20);
    expect(powerKw(null, 1)).toBeNull();
    expect(peakPowerKw(series([[0, 400], [10, 400]]), series([[0, 100], [10, -150]]))).toBe(60);
  });
});
