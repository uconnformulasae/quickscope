// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import type { LapWindow } from '../../lib/lap-compare';
import { OVERLAY_ITEM_KINDS } from '../../lib/overlayItems';
import { trackShape } from '../../lib/overlayMath';
import { applyOverlaySettings, DEFAULT_OVERLAY_SETTING, type OverlayStyle } from '../../lib/overlaySettings';
import type { OverlaySeries } from '../../lib/overlaySource';
import { channelPainter, isCanvasStyle } from './channelPainters';
import { itemPainter } from './itemPainters';

/** A 2D context that records what was drawn and does nothing else. */
function fakeContext() {
  const calls: string[] = [];
  const target: Record<string, unknown> = {
    measureText: (s: string) => ({ width: s.length * 6 }),
  };
  const ctx = new Proxy(target, {
    get: (obj, prop: string) => {
      if (prop in obj) return obj[prop];
      return (...args: unknown[]) => {
        calls.push(prop === 'fillText' ? `fillText:${String(args[0])}` : prop);
      };
    },
    set: (obj, prop: string, value) => {
      obj[prop] = value;
      return true;
    },
  });
  return { ctx: ctx as unknown as CanvasRenderingContext2D, calls };
}

const ramp = (name: string, from: number, to: number, unit = ''): OverlaySeries => ({
  name, label: name, unit,
  samples: Array.from({ length: 121 }, (_, i) => ({ timestamp: i * 1000, value: from + ((to - from) * i) / 120 })),
});

const laps: LapWindow[] = [
  { index: 0, lapNumber: 1, startMs: 10_000, endMs: 50_000, durationMs: 40_000 },
  { index: 1, lapNumber: 2, startMs: 50_000, endMs: 88_000, durationMs: 38_000 },
];

const everySlot: Record<string, OverlaySeries> = {
  lat: ramp('Lat', -1.5, 1.5, 'g'),
  long: ramp('Long', 1, -1.2, 'g'),
  throttle: ramp('TPS', 0, 100, '%'),
  brake: ramp('Brake', 30, 0, 'bar'),
  steering: ramp('Steer', -90, 90, '°'),
  gear: ramp('Gear', 0, 5),
  speed: ramp('Speed', 20, 120, 'km/h'),
  voltage: ramp('Volts', 400, 380, 'V'),
  current: ramp('Amps', -50, 200, 'A'),
};

const track = trackShape({
  timestamps: Array.from({ length: 50 }, (_, i) => i * 2000),
  lat: Array.from({ length: 50 }, (_, i) => 41.8 + 0.001 * Math.sin(i / 8)),
  lon: Array.from({ length: 50 }, (_, i) => -72.2 + 0.001 * Math.cos(i / 8)),
  speed: Array.from({ length: 50 }, (_, i) => 40 + i),
});

describe('item painters', () => {
  it.each(OVERLAY_ITEM_KINDS.map((def) => def.kind))('%s draws inside and outside the log', (kind) => {
    const paint = itemPainter(kind, { series: everySlot, laps, track });
    const { ctx, calls } = fakeContext();

    expect(() => paint(ctx, 200, 120, 60_000, true)).not.toThrow();
    expect(() => paint(ctx, 200, 120, -5_000, false)).not.toThrow();
    expect(calls.length).toBeGreaterThan(0);
  });

  it('says which channel an item is missing', () => {
    const { ctx, calls } = fakeContext();
    itemPainter('gg', { series: { lat: everySlot.lat }, laps: [], track: null })(ctx, 200, 200, 0, true);

    expect(calls).toContain('fillText:No longitudinal g channel');
  });

  it('explains a track map without GPS and a lap timer without laps', () => {
    const map = fakeContext();
    itemPainter('trackMap', { series: {}, laps: [], track: null })(map.ctx, 200, 200, 0, true);
    const timer = fakeContext();
    itemPainter('lapTimer', { series: {}, laps: [], track: null })(timer.ctx, 200, 80, 0, true);

    expect(map.calls).toContain('fillText:No GPS in this log');
    expect(timer.calls).toContain('fillText:No laps in this log');
  });

  it('shows the gear as N in neutral', () => {
    const { ctx, calls } = fakeContext();
    itemPainter('gear', { series: { gear: ramp('Gear', 0, 0) }, laps: [], track: null })(ctx, 80, 100, 1000, true);

    expect(calls).toContain('fillText:N');
  });

  it('times the running lap', () => {
    const { ctx, calls } = fakeContext();
    itemPainter('lapTimer', { series: {}, laps, track: null })(ctx, 240, 100, 62_340, true);

    expect(calls).toContain('fillText:LAP 2/2');
    expect(calls).toContain('fillText:12.34');
    expect(calls).toContain('fillText:Last 40.00');
  });
});

describe('channel painters', () => {
  const styles: OverlayStyle[] = ['bar', 'vbar', 'center', 'spark', 'graph', 'lights'];

  it('draws the mini graph with its name in capitals and the unit beside the value', () => {
    const [shown] = applyOverlaySettings(
      [{ id: 1, label: 'Oil Pressure', unit: 'psi', color: '#d97706', samples: ramp('Oil', 40, 60).samples }],
      { 'Oil Pressure': { ...DEFAULT_OVERLAY_SETTING, style: 'graph' } },
    );
    const { ctx, calls } = fakeContext();
    channelPainter({ ...shown, style: 'graph' })(ctx, 220, 110, 60_000, true);

    expect(calls).toContain('fillText:OIL PRESSURE');
    expect(calls).toContain('fillText:50.0');
    expect(calls).toContain('fillText:psi');
    expect(calls).toContain('stroke');
  });

  it.each(styles)('%s draws with a peak and warning levels set', (style) => {
    const [shown] = applyOverlaySettings(
      [{ id: 1, label: 'RPM', unit: 'rpm', color: '#f00', samples: ramp('RPM', 1000, 12000).samples }],
      { RPM: { ...DEFAULT_OVERLAY_SETTING, style, warn: 9000, crit: 11000, showPeak: true } },
    );
    if (!isCanvasStyle(shown.style)) throw new Error(`${style} should draw on a canvas`);
    const paint = channelPainter({ ...shown, style: shown.style });
    const { ctx, calls } = fakeContext();

    expect(() => paint(ctx, 200, 50, 115_000, true)).not.toThrow();
    expect(() => paint(ctx, 200, 50, 0, false)).not.toThrow();
    expect(calls).toContain('fill');
  });
});
