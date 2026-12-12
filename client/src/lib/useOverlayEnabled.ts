import { useCallback, useState } from 'react';

const STORAGE_KEY = 'quickscope-video-overlay';

function initial(): boolean {
  try {
    return localStorage.getItem(STORAGE_KEY) !== 'off';
  } catch {
    return true;
  }
}

/** Whether telemetry is drawn over the video. On by default; remembered. */
export function useOverlayEnabled(): [boolean, (on: boolean) => void] {
  const [enabled, setEnabled] = useState<boolean>(initial);
  const set = useCallback((on: boolean) => {
    setEnabled(on);
    try {
      localStorage.setItem(STORAGE_KEY, on ? 'on' : 'off');
    } catch {
      // private mode / quota — the choice just won't persist
    }
  }, []);
  return [enabled, set];
}
