import { useRememberedToggle } from './useRememberedToggle';

/** Whether telemetry is drawn over the video. On by default; remembered. */
export function useOverlayEnabled(): [boolean, (on: boolean) => void] {
  return useRememberedToggle('quickscope-video-overlay', true);
}
