import { useCallback, useState } from 'react';
import { clampWidth } from './useSidebarWidths';

/** Persisted height of the session video, like the sidebar widths.
 *  The drag writes the element's style directly and commits here once. */

const STORAGE_KEY = 'quickscope-video-height';

export const VIDEO_HEIGHT = { default: 224, min: 120, max: 900 } as const; // 224 = the old max-h-56

/** The chart under the video never shrinks below this. */
export const MIN_CHART_HEIGHT = 160;

function initialHeight(): number {
  try {
    const saved = Number(localStorage.getItem(STORAGE_KEY));
    return Number.isFinite(saved) && saved > 0 ? clampWidth(saved, VIDEO_HEIGHT) : VIDEO_HEIGHT.default;
  } catch {
    return VIDEO_HEIGHT.default;
  }
}

export function useVideoHeight() {
  const [height, setHeight] = useState<number>(initialHeight);

  const commitHeight = useCallback((next: number) => {
    const clamped = clampWidth(next, VIDEO_HEIGHT);
    setHeight(clamped);
    try {
      localStorage.setItem(STORAGE_KEY, String(clamped));
    } catch {
      // private mode / quota — the height just won't persist
    }
  }, []);

  return { height, commitHeight } as const;
}
