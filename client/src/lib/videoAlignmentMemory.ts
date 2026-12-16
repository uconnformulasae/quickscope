/**
 * Last sync for each (log, video file name), so removing a video and
 * attaching the same file again brings its alignment back.
 */

const STORAGE_KEY = 'quickscope-video-alignments';
// Oldest entries are dropped past this; each is a few dozen bytes.
const MAX_ENTRIES = 500;

type Alignments = Record<string, number>;

function keyFor(sessionId: string, videoName: string): string {
  return `${sessionId}\n${videoName}`;
}

function read(): Alignments {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Alignments) : {};
  } catch (err) {
    console.error('Saved video alignments are unreadable, starting fresh:', err);
    return {};
  }
}

export function rememberedAlignment(sessionId: string, videoName: string): number | null {
  const value = read()[keyFor(sessionId, videoName)];
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export function rememberAlignment(sessionId: string, videoName: string, offsetSec: number): void {
  if (!Number.isFinite(offsetSec)) return;
  const key = keyFor(sessionId, videoName);
  const alignments = read();
  // Re-insert so the newest entry is last and trimming drops the oldest.
  delete alignments[key];
  alignments[key] = offsetSec;
  const keys = Object.keys(alignments);
  for (const stale of keys.slice(0, Math.max(0, keys.length - MAX_ENTRIES))) delete alignments[stale];
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(alignments));
  } catch (err) {
    console.error('Failed to remember the video alignment:', err);
  }
}
