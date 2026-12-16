// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { canKeepVideoHandles } from './videoHandleStore';

afterEach(() => {
  delete window.quickscope;
  delete (window as { showOpenFilePicker?: unknown }).showOpenFilePicker;
  vi.unstubAllGlobals();
});

describe('canKeepVideoHandles', () => {
  it('uses file handles in a browser that supports them', () => {
    vi.stubGlobal('indexedDB', {});
    (window as { showOpenFilePicker?: unknown }).showOpenFilePicker = vi.fn();
    expect(canKeepVideoHandles()).toBe(true);
  });

  it('uses the real file path in Electron, so there is no permission prompt', () => {
    vi.stubGlobal('indexedDB', {});
    (window as { showOpenFilePicker?: unknown }).showOpenFilePicker = vi.fn();
    window.quickscope = { getPathForFile: () => 'D:\\videos\\lap.mp4' };
    expect(canKeepVideoHandles()).toBe(false);
  });

  it('falls back to the file input where the picker is missing', () => {
    vi.stubGlobal('indexedDB', {});
    expect(canKeepVideoHandles()).toBe(false);
  });
});
