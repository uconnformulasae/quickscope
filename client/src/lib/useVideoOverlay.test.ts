// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { itemWidgetKey } from './overlayLayout';
import { DEFAULT_OVERLAY_SETTING } from './overlaySettings';
import { useVideoOverlay } from './useVideoOverlay';

afterEach(() => {
  localStorage.clear();
});

describe('useVideoOverlay', () => {
  it('remembers added items and slot picks across reloads', () => {
    const first = renderHook(() => useVideoOverlay());
    act(() => first.result.current.items.addItem('gg'));
    const id = first.result.current.items.items[0].id;
    act(() => first.result.current.items.setItemChannel(id, 'lat', 'GPS_LateralAcc'));

    const second = renderHook(() => useVideoOverlay());
    expect(second.result.current.items.items).toEqual([{ id, kind: 'gg', channels: { lat: 'GPS_LateralAcc' } }]);
  });

  it('goes back to automatic when a slot is cleared, and removes items', () => {
    const { result } = renderHook(() => useVideoOverlay());
    act(() => result.current.items.addItem('pedals'));
    const id = result.current.items.items[0].id;
    act(() => result.current.items.setItemChannel(id, 'brake', 'RBrakePressCorr'));
    act(() => result.current.items.setItemChannel(id, 'brake', ''));
    expect(result.current.items.items[0].channels).toEqual({});

    act(() => result.current.items.removeItem(id));
    expect(result.current.items.items).toEqual([]);
  });

  it('saves the whole setup as a layout and loads it back', () => {
    const { result } = renderHook(() => useVideoOverlay());
    act(() => result.current.settings.update('RPM', { style: 'lights' }));
    act(() => result.current.items.addItem('lapTimer'));
    const key = itemWidgetKey(result.current.items.items[0].id);
    act(() => result.current.layout.setLayout(key, { x: 0.5, y: 0.5, size: 0.2 }));
    act(() => result.current.presets.save('  Race  '));

    act(() => result.current.settings.reset('RPM'));
    act(() => result.current.items.replaceAll([]));
    act(() => result.current.layout.resetLayouts());
    act(() => result.current.presets.apply(result.current.presets.saved.Race));

    expect(result.current.settings.settings.RPM).toEqual({ ...DEFAULT_OVERLAY_SETTING, style: 'lights' });
    expect(result.current.items.items.map((i) => i.kind)).toEqual(['lapTimer']);
    expect(result.current.layout.layouts[key]).toEqual({ x: 0.5, y: 0.5, size: 0.2 });
  });

  it('swaps in a built-in item set, dropping the old items positions but keeping channel styles', () => {
    const { result } = renderHook(() => useVideoOverlay());
    act(() => result.current.settings.update('RPM', { style: 'ring' }));
    act(() => result.current.items.addItem('gear'));
    const oldKey = itemWidgetKey(result.current.items.items[0].id);
    act(() => result.current.layout.setLayout(oldKey, { x: 0.1, y: 0.1, size: 0.1 }));
    act(() => result.current.layout.setLayout('channel:RPM', { x: 0.2, y: 0.2, size: 0.2 }));

    act(() => result.current.presets.applyBuiltIn(['gg', 'trackMap']));

    expect(result.current.items.items.map((i) => i.kind)).toEqual(['gg', 'trackMap']);
    expect(result.current.layout.layouts[oldKey]).toBeUndefined();
    expect(result.current.layout.layouts['channel:RPM']).toBeDefined();
    expect(result.current.settings.settings.RPM.style).toBe('ring');
  });

  it('ignores a layout saved without a name, and deletes saved ones', () => {
    const { result } = renderHook(() => useVideoOverlay());
    act(() => result.current.presets.save('   '));
    expect(result.current.presets.saved).toEqual({});

    act(() => result.current.presets.save('A'));
    act(() => result.current.presets.remove('A'));
    expect(result.current.presets.saved).toEqual({});
  });
});
