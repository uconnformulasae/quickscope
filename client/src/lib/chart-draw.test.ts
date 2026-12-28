import { describe, expect, it } from 'vitest';
import { drawOverlayLegend, drawStrips, overlayLegendHeight } from './chart-draw';
import type { ChartColors, DrawContext, StripLayout } from './chart-utils';
import { lapColor } from './lap-compare';
import type { ChannelSample, XRKSession } from './xrk-parser';

/** Records strokeStyle and dash pattern at each stroke(). */
function recordingContext() {
  const strokes: { style: unknown; dash: number[] }[] = [];
  const texts: { text: string; y: number }[] = [];
  const ops: { op: string; args: unknown[] }[] = [];
  let dash: number[] = [];
  const stack: { strokeStyle: unknown; dash: number[] }[] = [];
  const ctx: Record<string, unknown> = {
    fillStyle: '', strokeStyle: '', lineWidth: 1, font: '', textAlign: 'left', globalAlpha: 1, lineJoin: 'round',
    measureText: (t: string) => ({ width: t.length * 6 }),
    setLineDash: (d: number[]) => { dash = d; },
    save: () => stack.push({ strokeStyle: ctx.strokeStyle, dash }),
    restore: () => { const p = stack.pop(); if (p) { ctx.strokeStyle = p.strokeStyle; dash = p.dash; } },
    stroke: () => { strokes.push({ style: ctx.strokeStyle, dash }); ops.push({ op: 'stroke', args: [ctx.strokeStyle] }); },
    rect: (...a: unknown[]) => ops.push({ op: 'rect', args: a }),
    clip: () => ops.push({ op: 'clip', args: [] }),
    roundRect: (...a: unknown[]) => ops.push({ op: 'roundRect', args: a }),
    fillText: (text: string, _x: number, y: number) => texts.push({ text, y }),
  };
  for (const op of ['beginPath', 'moveTo', 'lineTo', 'fill', 'arc', 'fillRect', 'translate', 'rotate', 'closePath']) {
    ctx[op] = () => {};
  }
  return { ctx: ctx as unknown as CanvasRenderingContext2D, strokes, texts, ops };
}

const colors = {
  grid: 'grid', text: 'text', cursor: 'c', cursorPill: 'p', cursorPillText: 'pt', deltaFill: 'df', deltaLine: 'dl',
  separator: 'sep', hoverLine: 'h', lapMarker: 'lm', lapText: 'lt',
} as ChartColors;

const lap = (offset: number): ChannelSample[] =>
  Array.from({ length: 50 }, (_, i) => ({ timestamp: i * 100, value: offset + i }));

function makeDc(chartMode: 'separate' | 'overlay') {
  const { ctx, strokes, texts, ops } = recordingContext();
  const strip: StripLayout = { top: 0, height: 100, channelId: 1, color: '#ff0000', label: 'RPM', units: 'rpm' };
  const lapA = lap(0), lapB = lap(10);
  const dc = {
    ctx, w: 1000, h: 300, lm: 60, rm: 20, plotW: 920, xRange: [0, 5] as [number, number], xTicks: [],
    strips: [strip],
    channelDataMap: new Map([[1, { def: { shortName: 'RPM', units: 'rpm', color: '#ff0000' }, allSamples: lapA }]]),
    chartMode, sharedYRanges: new Map(),
    timeToX: (t: number) => dc.lm + ((t - dc.xRange[0]) / (dc.xRange[1] - dc.xRange[0])) * dc.plotW,
    overlayAxisLayout: { unitAxes: new Map([['rpm', { side: 'left' as const, sideIndex: 0 }]]), axisCount: 1 },
    session: { lapMarkers: [], logStartMs: null } as unknown as XRKSession,
    smoothedYRanges: new Map(), needsDrawRef: { current: false }, colors, fontScale: 1,
    compare: { laps: [], series: new Map([[1, [lapA, lapB]]]) },
  } as DrawContext;
  return { dc, strokes, texts, ops };
}

describe('drawStrips in lap compare mode', () => {
  it('draws one trace per lap in lap colours on separate strips', () => {
    const { dc, strokes } = makeDc('separate');
    drawStrips(dc);
    const styles = strokes.map(s => s.style);
    expect(styles).toContain(lapColor(0));
    expect(styles).toContain(lapColor(1));
  });

  it('keeps the channel colour and dashes later laps in overlay mode', () => {
    const { dc, strokes } = makeDc('overlay');
    drawStrips(dc);
    const traces = strokes.filter(s => s.style === '#ff0000');
    expect(traces.some(s => s.dash.length === 0)).toBe(true);
    expect(traces.some(s => s.dash.join(',') === '6,3')).toBe(true);
  });
});

describe('min/max readout', () => {
  it('sits at the bottom of the strip, clear of the cursor pill at the top', () => {
    const { dc, texts } = makeDc('separate');
    drawStrips(dc);
    const readout = texts.find(t => t.text.startsWith('min '));
    expect(readout).toBeTruthy();
    expect(readout!.y).toBeGreaterThan(50); // strip is 0..100; pill occupies the top ~24px
  });
});

describe('overlay legend band', () => {
  it('reserves height only in overlay mode', () => {
    expect(overlayLegendHeight(makeDc('separate').dc)).toBe(0);
    expect(overlayLegendHeight(makeDc('overlay').dc)).toBeGreaterThan(0);
  });

  it('wraps onto more rows (taller band, two text baselines) when the plot is narrow', () => {
    const wide = makeDc('overlay');
    const narrow = makeDc('overlay');
    const second = { ...narrow.dc.strips[0], channelId: 2, color: '#00ff00', label: 'Speed' };
    for (const d of [wide.dc, narrow.dc]) {
      d.strips = [...d.strips, second];
      d.channelDataMap = new Map([...d.channelDataMap, [2, { def: { shortName: 'Speed', units: 'km/h', color: '#00ff00' }, allSamples: lap(5) }]]);
      d.compare = null;
    }
    narrow.dc.w = 260; narrow.dc.plotW = 180;
    expect(overlayLegendHeight(narrow.dc)).toBeGreaterThan(overlayLegendHeight(wide.dc));
    drawOverlayLegend(narrow.dc);
    const ys = new Set(narrow.texts.map(t => t.y));
    expect(ys.size).toBe(2);
  });
});

describe('lap labels', () => {
  it('skips a lap label that would overlap its neighbour', () => {
    const { dc, texts } = makeDc('separate');
    dc.compare = null;
    dc.session = { lapMarkers: [{ timestamp: 1000, lapNumber: 1 }, { timestamp: 1010, lapNumber: 2 }, { timestamp: 4000, lapNumber: 3 }], logStartMs: null } as unknown as XRKSession;
    drawStrips(dc);
    const laps = texts.filter(t => /^L\d+$/.test(t.text)).map(t => t.text);
    expect(laps).toEqual(['L1', 'L3']);
  });
});

describe('trace bounds and label order', () => {
  it('clips traces to the plot area', () => {
    const { dc, ops } = makeDc('separate');
    drawStrips(dc);
    const clipAt = ops.findIndex(o => o.op === 'clip');
    expect(clipAt).toBeGreaterThan(0);
    expect(ops[clipAt - 1]).toEqual({ op: 'rect', args: [60, 0, 920, 100] });
  });

  it('draws min/max boxes after every trace in overlay mode', () => {
    const { dc, ops } = makeDc('overlay');
    dc.compare = null;
    const second = { ...dc.strips[0], channelId: 2, color: '#00ff00', label: 'Speed' };
    dc.strips = [...dc.strips, second];
    dc.channelDataMap = new Map([...dc.channelDataMap, [2, { def: { shortName: 'Speed', units: 'km/h', color: '#00ff00' }, allSamples: lap(5) }]]);
    drawStrips(dc);
    const lastTrace = ops.map(o => o.op === 'stroke' && o.args[0] === '#00ff00').lastIndexOf(true);
    const firstBox = ops.findIndex(o => o.op === 'roundRect');
    expect(firstBox).toBeGreaterThan(lastTrace);
  });
});

describe('frame cache', () => {
  // A redraw that only moves the cursor must not walk the samples again.
  // 10,000 samples over the 5 s view: far more than the plot's 920 px.
  const dense = Array.from({ length: 10_000 }, (_, i) => ({ timestamp: i / 2, value: i % 100 }));

  function countingDc() {
    const { dc } = makeDc('separate');
    dc.compare = null;
    dc.cache = new WeakMap();
    let reads = 0;
    /** The samples, counting every element read. */
    const counted = (samples: ChannelSample[]) => new Proxy(samples, {
      get(target, key, receiver) {
        if (typeof key === 'string' && /^\d+$/.test(key)) reads++;
        return Reflect.get(target, key, receiver);
      },
    });
    dc.channelDataMap.get(1)!.allSamples = counted(dense);
    /** Draws one frame and returns how many samples it read. */
    const draw = () => { reads = 0; drawStrips(dc); return reads; };
    return { dc, counted, draw };
  }

  it('reuses one scan across frames at the same zoom', () => {
    const { draw } = countingDc();
    expect(draw()).toBeGreaterThanOrEqual(dense.length);
    expect(draw()).toBeLessThan(dense.length);
  });

  it('rescans when the zoom changes', () => {
    const { dc, draw } = countingDc();
    draw();
    dc.xRange = [1, 4]; // 6,000 samples in view
    expect(draw()).toBeGreaterThanOrEqual(6_000);
    expect(draw()).toBeLessThan(6_000);
  });

  it('scans a channel again when it gets new data', () => {
    const { dc, counted, draw } = countingDc();
    draw();
    dc.channelDataMap.get(1)!.allSamples = counted([...dense]);
    expect(draw()).toBeGreaterThanOrEqual(dense.length);
  });

  it('draws the same thing with and without the cache', () => {
    const cached = makeDc('overlay');
    cached.dc.cache = new WeakMap();
    const plain = makeDc('overlay');
    drawStrips(cached.dc);
    drawStrips(cached.dc);
    drawStrips(plain.dc);
    drawStrips(plain.dc);
    expect(cached.ops).toEqual(plain.ops);
    expect(cached.texts).toEqual(plain.texts);
  });
});

describe('y-range easing', () => {
  // The chart reuses a cached layer once the glide ends, so the glide has to
  // end on an exact value -- an asymptote would shift the axis by a fraction of
  // a pixel on every later redraw and the cached pixels would drift from it.
  it('lands exactly on its target and then stops asking for frames', () => {
    const { dc } = makeDc('separate');
    // A zoom leaves the stored range lagging behind the new target; that lag is
    // what the glide works off.
    dc.smoothedYRanges.set('ch:1', [-500, 500]);
    let last: [number, number] | undefined;
    for (let i = 0; i < 200; i++) {
      dc.needsDrawRef.current = false;
      drawStrips(dc);
      last = dc.smoothedYRanges.get('ch:1');
      if (!dc.needsDrawRef.current) break;
    }
    expect(dc.needsDrawRef.current).toBe(false);

    const settled = last;
    dc.needsDrawRef.current = false;
    drawStrips(dc);
    expect(dc.smoothedYRanges.get('ch:1')).toEqual(settled);
    expect(dc.needsDrawRef.current).toBe(false);
  });
});
