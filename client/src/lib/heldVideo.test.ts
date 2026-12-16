import { afterEach, describe, expect, it, vi } from 'vitest';
import { dropHeldVideo, heldVideo, holdVideo, updateHeldOffset } from './heldVideo';

afterEach(() => {
  dropHeldVideo('a');
  dropHeldVideo('b');
  vi.unstubAllGlobals();
});

describe('heldVideo', () => {
  it('keeps an attached file after the log is closed', () => {
    const file = new File(['x'], 'lap.mp4');
    holdVideo('a', { file, objectUrl: 'blob:lap', name: 'lap.mp4', path: null, offsetSec: 1.5 });
    expect(heldVideo('a')).toEqual({
      file, objectUrl: 'blob:lap', name: 'lap.mp4', path: null, offsetSec: 1.5,
    });
    expect(heldVideo('b')).toBeNull();
  });

  it('releases the previous preview when a different file is attached', () => {
    const revoke = vi.fn();
    vi.stubGlobal('URL', { revokeObjectURL: revoke });
    holdVideo('a', { file: null, objectUrl: 'blob:old', name: 'old.mp4', path: null, offsetSec: 0 });
    holdVideo('a', { file: null, objectUrl: 'blob:new', name: 'new.mp4', path: null, offsetSec: 0 });
    expect(revoke).toHaveBeenCalledWith('blob:old');
    expect(heldVideo('a')?.objectUrl).toBe('blob:new');
  });

  it('keeps the nudged offset with the file', () => {
    holdVideo('a', { file: null, objectUrl: 'blob:lap', name: 'lap.mp4', path: null, offsetSec: 0 });
    updateHeldOffset('a', 0.25);
    expect(heldVideo('a')?.offsetSec).toBe(0.25);
  });

  it('drops the file and its preview when the video is removed', () => {
    const revoke = vi.fn();
    vi.stubGlobal('URL', { revokeObjectURL: revoke });
    holdVideo('a', { file: null, objectUrl: 'blob:lap', name: 'lap.mp4', path: null, offsetSec: 2 });
    dropHeldVideo('a');
    expect(revoke).toHaveBeenCalledWith('blob:lap');
    expect(heldVideo('a')).toBeNull();
  });
});
