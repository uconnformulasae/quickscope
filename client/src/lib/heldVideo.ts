/**
 * The picked video stays with its log for this page.
 *
 * Attaching only keeps a handle to the file, which is why it is instant.
 * Closing the log used to drop that handle. This map keeps it, keyed like the
 * saved graphs, so opening the log again does not ask for the file.
 */

export interface HeldVideo {
  file: File | null;
  objectUrl: string | null;
  name: string | null;
  path: string | null;
  offsetSec: number;
}

const held = new Map<string, HeldVideo>();

function release(objectUrl: string | null): void {
  if (!objectUrl || typeof URL.revokeObjectURL !== 'function') return;
  URL.revokeObjectURL(objectUrl);
}

function hasVideo(video: HeldVideo): boolean {
  return video.objectUrl != null || video.path != null || video.file != null;
}

/** Remember the video for `sessionId`. Replaces a previous one and releases its preview URL. */
export function holdVideo(sessionId: string, video: HeldVideo): void {
  const previous = held.get(sessionId);
  if (!hasVideo(video)) {
    release(previous?.objectUrl ?? null);
    held.delete(sessionId);
    return;
  }
  if (previous?.objectUrl && previous.objectUrl !== video.objectUrl) {
    release(previous.objectUrl);
  }
  held.set(sessionId, video);
}

export function heldVideo(sessionId: string): HeldVideo | null {
  return held.get(sessionId) ?? null;
}

export function updateHeldOffset(sessionId: string, offsetSec: number): void {
  const current = held.get(sessionId);
  if (!current) return;
  held.set(sessionId, { ...current, offsetSec });
}

/** Forget the video and release its preview URL. */
export function dropHeldVideo(sessionId: string): void {
  const current = held.get(sessionId);
  release(current?.objectUrl ?? null);
  held.delete(sessionId);
}
