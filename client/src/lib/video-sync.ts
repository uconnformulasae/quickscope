/** Link a local video to session time: videoTime = sessionTime + offsetSec. */

const VIDEO_EXTENSIONS = ['.mp4', '.m4v', '.mov', '.webm', '.mkv'];

/** Rates a phone or onboard camera is likely to have recorded. */
export const FRAME_RATES = [24, 25, 30, 60] as const;
export const DEFAULT_FRAME_RATE = 30;

declare global {
  interface Window {
    quickscope?: {
      /** Electron: absolute path for a file the user picked or dropped. */
      getPathForFile?: (file: File) => string;
    };
  }
}

export function isVideoFileName(name: string): boolean {
  const lower = name.toLowerCase();
  return VIDEO_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

/** Real disk path when running in Electron; null in a plain browser. */
export function pathForVideoFile(file: File): string | null {
  if (typeof window === 'undefined') return null;
  const fromBridge = window.quickscope?.getPathForFile?.(file);
  return typeof fromBridge === 'string' && fromBridge.length > 0 ? fromBridge : null;
}

function clampTime(value: number, maxSec: number | null | undefined): number {
  let next = value;
  if (next < 0) next = 0;
  // A missing or not-yet-loaded duration is not a zero-length video.
  if (maxSec != null && Number.isFinite(maxSec) && maxSec > 0 && next > maxSec) next = maxSec;
  return next;
}

/** Length of one video frame. An unusable rate falls back to 30 fps. */
export function frameStepSec(framesPerSecond: number): number {
  if (!Number.isFinite(framesPerSecond) || framesPerSecond <= 0) return 1 / DEFAULT_FRAME_RATE;
  return 1 / framesPerSecond;
}

/** How far the video is ahead of the session cursor. Negative if the camera started first. */
export function alignOffsetSec(videoTimeSec: number, sessionTimeSec: number): number {
  return videoTimeSec - sessionTimeSec;
}

/** Video playhead for a session time, clamped to the video. */
export function videoTimeForSession(
  sessionTimeSec: number,
  offsetSec: number,
  videoDurationSec?: number | null,
): number {
  return clampTime(sessionTimeSec + offsetSec, videoDurationSec);
}

/** Session time for a video playhead, clamped to the log. */
export function sessionTimeForVideo(
  videoTimeSec: number,
  offsetSec: number,
  sessionDurationSec?: number | null,
): number {
  return clampTime(videoTimeSec - offsetSec, sessionDurationSec);
}
