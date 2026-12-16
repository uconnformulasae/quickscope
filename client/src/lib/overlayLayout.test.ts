import { describe, expect, it } from 'vitest';
import {
  MAX_WIDGET_SIZE, MIN_WIDGET_SIZE, defaultLayouts, itemWidgetKey, movedLayout, resizedLayout,
  sanitizeWidgetLayout, widgetKey,
} from './overlayLayout';
import type { ShownOverlayChannel } from './overlaySettings';

function channel(sourceName: string, style: ShownOverlayChannel['style']): ShownOverlayChannel {
  return {
    id: sourceName.length, label: sourceName, sourceName, unit: '', color: '#fff', samples: [], style,
    min: 0, max: 1, warn: null, crit: null, showPeak: false,
  };
}

describe('defaultLayouts', () => {
  it('stacks numbers down the left, and puts rings along the top right', () => {
    const layouts = defaultLayouts([channel('Coolant', 'number'), channel('RPM', 'ring'), channel('Speed', 'number')]);

    const coolant = layouts[widgetKey({ sourceName: 'Coolant' })];
    const speed = layouts[widgetKey({ sourceName: 'Speed' })];
    expect(coolant.x).toBe(speed.x);
    expect(speed.y).toBeGreaterThan(coolant.y);
    expect(layouts[widgetKey({ sourceName: 'RPM' })].x).toBeGreaterThan(0.5);
  });

  it('puts added items along the bottom, left to right', () => {
    const items = [{ key: itemWidgetKey('a'), aspect: 1, size: 0.3 }, { key: itemWidgetKey('b'), aspect: 2, size: 0.2 }];

    const layouts = defaultLayouts([], items);

    expect(layouts[itemWidgetKey('a')]).toMatchObject({ x: 0.01, size: 0.3 });
    expect(layouts[itemWidgetKey('a')].y + 0.3).toBeCloseTo(0.99);
    expect(layouts[itemWidgetKey('b')].x).toBeGreaterThan(layouts[itemWidgetKey('a')].x);
  });

  it('lays out bars and sparklines with the drawn channels at the top right', () => {
    const layouts = defaultLayouts([channel('Speed', 'bar'), channel('Volts', 'spark')]);

    expect(layouts[widgetKey({ sourceName: 'Speed' })].y).toBeCloseTo(0.01);
    expect(layouts[widgetKey({ sourceName: 'Volts' })].x).toBeLessThan(layouts[widgetKey({ sourceName: 'Speed' })].x);
  });

  it('keeps every default inside the picture, even with many channels', () => {
    const many = Array.from({ length: 30 }, (_, i) => channel(`ch${i}`, i % 2 ? 'ring' : 'number'));
    for (const layout of Object.values(defaultLayouts(many))) {
      expect(layout.x).toBeGreaterThanOrEqual(0);
      expect(layout.y).toBeGreaterThanOrEqual(0);
      expect(layout.y + layout.size).toBeLessThanOrEqual(1);
    }
  });
});

describe('movedLayout', () => {
  const start = { x: 0.4, y: 0.4, size: 0.1 };

  it('moves by the dragged fraction of the video', () => {
    expect(movedLayout(start, 0.1, -0.2, 0.2, 0.1)).toEqual({ x: 0.5, y: 0.2, size: 0.1 });
  });

  it('stops at the edges of the picture', () => {
    expect(movedLayout(start, -1, -1, 0.2, 0.1)).toMatchObject({ x: 0, y: 0 });
    // A 0.2-wide item can go no further right than 0.8.
    expect(movedLayout(start, 1, 1, 0.2, 0.1)).toMatchObject({ x: 0.8, y: 0.9 });
  });
});

describe('resizedLayout', () => {
  it('scales the size', () => {
    expect(resizedLayout({ x: 0, y: 0, size: 0.1 }, 2).size).toBeCloseTo(0.2);
  });

  it('stays between the size limits', () => {
    expect(resizedLayout({ x: 0, y: 0, size: 0.1 }, 0.01).size).toBe(MIN_WIDGET_SIZE);
    expect(resizedLayout({ x: 0, y: 0, size: 0.5 }, 10).size).toBe(MAX_WIDGET_SIZE);
  });

  it('does not grow past the bottom of the picture', () => {
    expect(resizedLayout({ x: 0, y: 0.7, size: 0.2 }, 3).size).toBeCloseTo(0.3);
  });
});

describe('sanitizeWidgetLayout', () => {
  it('keeps a valid layout', () => {
    expect(sanitizeWidgetLayout({ x: 0.1, y: 0.2, size: 0.3 })).toEqual({ x: 0.1, y: 0.2, size: 0.3 });
  });

  it('drops anything outside the picture or malformed', () => {
    expect(sanitizeWidgetLayout({ x: 1.5, y: 0, size: 0.1 })).toBeNull();
    expect(sanitizeWidgetLayout({ x: '0', y: 0, size: 0.1 })).toBeNull();
    expect(sanitizeWidgetLayout(null)).toBeNull();
  });
});
