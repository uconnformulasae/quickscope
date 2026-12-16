import { describe, expect, it } from 'vitest';
import { builtInItems, sanitizePreset } from './overlayPresets';

describe('sanitizePreset', () => {
  it('keeps the valid parts of a saved preset', () => {
    const preset = sanitizePreset({
      name: ' Race ',
      settings: { RPM: { style: 'ring' } },
      items: [{ id: 'a', kind: 'gg', channels: {} }, { id: 'b', kind: 'nope' }],
      layouts: { 'item:a': { x: 0.1, y: 0.1, size: 0.2 }, bad: { x: 5, y: 0, size: 0.1 } },
    });

    expect(preset?.name).toBe('Race');
    expect(preset?.settings.RPM.style).toBe('ring');
    expect(preset?.items.map((i) => i.id)).toEqual(['a']);
    expect(Object.keys(preset!.layouts)).toEqual(['item:a']);
  });

  it.each([null, {}, { name: '  ' }, { name: 3 }])('rejects %j', (raw) => {
    expect(sanitizePreset(raw)).toBeNull();
  });
});

describe('builtInItems', () => {
  it('makes fresh items with unique ids', () => {
    const items = builtInItems(['gg', 'gg']);

    expect(items.map((i) => i.kind)).toEqual(['gg', 'gg']);
    expect(items[0].id).not.toBe(items[1].id);
  });
});
