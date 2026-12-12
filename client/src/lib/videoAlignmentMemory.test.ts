// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { rememberAlignment, rememberedAlignment } from './videoAlignmentMemory';

afterEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
});

describe('video alignment memory', () => {
  it('remembers the sync per log and video file', () => {
    rememberAlignment('log-a', 'run.mp4', -185.3);
    rememberAlignment('log-b', 'run.mp4', 12);

    expect(rememberedAlignment('log-a', 'run.mp4')).toBe(-185.3);
    expect(rememberedAlignment('log-b', 'run.mp4')).toBe(12);
    expect(rememberedAlignment('log-a', 'other.mp4')).toBeNull();
  });

  it('keeps the latest sync for the same file', () => {
    rememberAlignment('log-a', 'run.mp4', -100);
    rememberAlignment('log-a', 'run.mp4', -101);
    expect(rememberedAlignment('log-a', 'run.mp4')).toBe(-101);
  });

  it('ignores a non-finite sync', () => {
    rememberAlignment('log-a', 'run.mp4', Number.NaN);
    expect(rememberedAlignment('log-a', 'run.mp4')).toBeNull();
  });

  it('starts fresh, and says so, when the saved data is corrupt', () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    localStorage.setItem('quickscope-video-alignments', '{not json');

    expect(rememberedAlignment('log-a', 'run.mp4')).toBeNull();
    expect(logged).toHaveBeenCalled();
  });
});
