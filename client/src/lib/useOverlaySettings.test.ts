// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_OVERLAY_SETTING } from './overlaySettings';
import { useOverlaySettings } from './useOverlaySettings';

afterEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
});

describe('useOverlaySettings', () => {
  it('remembers a channel setup for the next log', () => {
    const first = renderHook(() => useOverlaySettings());
    act(() => first.result.current.update('RPM', { style: 'ring', name: 'Engine' }));
    act(() => first.result.current.update('RPM', { max: 16000 }));

    const second = renderHook(() => useOverlaySettings());
    expect(second.result.current.settings.RPM).toEqual({
      ...DEFAULT_OVERLAY_SETTING, style: 'ring', name: 'Engine', max: 16000,
    });
  });

  it('forgets a channel when it is reset', () => {
    const { result } = renderHook(() => useOverlaySettings());
    act(() => result.current.update('RPM', { style: 'ring' }));
    act(() => result.current.reset('RPM'));

    expect(result.current.settings.RPM).toBeUndefined();
    expect(renderHook(() => useOverlaySettings()).result.current.settings.RPM).toBeUndefined();
  });

  it('starts from defaults, and says so, when the saved data is corrupt', () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    localStorage.setItem('quickscope-overlay-settings', '{nope');

    expect(renderHook(() => useOverlaySettings()).result.current.settings).toEqual({});
    expect(logged).toHaveBeenCalled();
  });
});
