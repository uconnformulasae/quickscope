// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { useRememberedToggle } from './useRememberedToggle';

afterEach(() => localStorage.clear());

describe('useRememberedToggle', () => {
  it('starts at the default when nothing is saved', () => {
    expect(renderHook(() => useRememberedToggle('k', true)).result.current[0]).toBe(true);
    expect(renderHook(() => useRememberedToggle('k2', false)).result.current[0]).toBe(false);
  });

  it('remembers the choice for the next mount', () => {
    const first = renderHook(() => useRememberedToggle('k', false));
    act(() => first.result.current[1](true));
    expect(first.result.current[0]).toBe(true);

    const second = renderHook(() => useRememberedToggle('k', false));
    expect(second.result.current[0]).toBe(true);
  });

  it('keeps an "off" choice even when the default is on', () => {
    localStorage.setItem('k', 'off');
    expect(renderHook(() => useRememberedToggle('k', true)).result.current[0]).toBe(false);
  });
});
