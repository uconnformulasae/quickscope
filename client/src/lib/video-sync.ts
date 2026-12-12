/** Link a local video to session time: videoTime = sessionTime + offsetSec. */

const VIDEO_EXTENSIONS = ['.mp4', '.m4v', '.mov', '.webm', '.mkv'];

/** A chart click can pick the matching moment while aligning; other jumps (lap table, etc.) cannot. */
export type VideoSeekSource = 'chart-click' | 'navigation';

export type SeekVideo = (sessionTimeSec: number, source?: VideoSeekSource) => void;

/** Used when the file does not report a frame rate. The viewer cannot override it. */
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

/**
 * Log time shown at video 0:00. This is how people read a sync ("the video
 * starts 3 minutes into the log"), so the panel edits this instead of the offset.
 */
export function logTimeAtVideoStart(offsetSec: number): number {
  return -offsetSec;
}

export function offsetForLogTimeAtVideoStart(logTimeSec: number): number {
  return -logTimeSec;
}

/** `m:ss.s` (or `h:mm:ss.s`), with a leading minus when the camera started first. */
export function formatLogTime(seconds: number): string {
  const sign = seconds < 0 ? '-' : '';
  const tenths = Math.round(Math.abs(seconds) * 10);
  const totalSec = Math.floor(tenths / 10);
  const fraction = tenths % 10;
  const hours = Math.floor(totalSec / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const secs = String(totalSec % 60).padStart(2, '0');
  const tail = fraction ? `${secs}.${fraction}` : secs;
  return hours
    ? `${sign}${hours}:${String(minutes).padStart(2, '0')}:${tail}`
    : `${sign}${minutes}:${tail}`;
}

/** Reads `3:00`, `1:02:03.5`, `-0:05` or plain seconds like `180`. Null if it isn't a time. */
export function parseLogTime(text: string): number | null {
  const trimmed = text.trim();
  const match = /^(-)?(\d+(?:\.\d+)?)(?::(\d+(?:\.\d+)?))?(?::(\d+(?:\.\d+)?))?$/.exec(trimmed);
  if (!match) return null;
  const [, minus, first, second, third] = match;
  const parts = [first, second, third].filter((part): part is string => part != null).map(Number);
  // Only the first field may exceed 59 ("90" or "90:00" are fine, "1:75" is a typo).
  if (parts.slice(1).some((part) => part >= 60)) return null;
  const seconds = parts.reduce((total, part) => total * 60 + part, 0);
  return minus ? -seconds : seconds;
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
