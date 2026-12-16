/**
 * Sync a video by the real clock time of its first frame ("the video starts
 * at 6:01:45"), using the log's wall-clock start. Offsets follow video-sync:
 * videoTime = sessionTime + offsetSec.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

interface ClockTime {
  hours: number;
  minutes: number;
  seconds: number;
  meridiem: 'am' | 'pm' | null;
}

/** Reads `6:03:04`, `18:03`, `6:03:04.5 PM`, `6:03pm`. Null if it isn't a clock time. */
export function parseClockTime(text: string): ClockTime | null {
  const match = /^(\d{1,2}):(\d{2})(?::(\d{2}(?:\.\d+)?))?\s*([ap])?\.?\s*(?:m\.?)?$/i.exec(text.trim());
  if (!match) return null;
  const [, h, m, s, ap] = match;
  const hours = Number(h);
  const minutes = Number(m);
  const seconds = s == null ? 0 : Number(s);
  const meridiem = ap ? (ap.toLowerCase() === 'a' ? 'am' : 'pm') : null;
  if (minutes >= 60 || seconds >= 60) return null;
  if (meridiem ? hours < 1 || hours > 12 : hours > 23) return null;
  return { hours, minutes, seconds, meridiem };
}

function candidateHours({ hours, meridiem }: ClockTime): number[] {
  if (meridiem === 'am') return [hours % 12];
  if (meridiem === 'pm') return [(hours % 12) + 12];
  // No AM/PM: "6:03" could be morning or evening, "18:03" can only be evening.
  return hours >= 1 && hours <= 12 ? [hours % 12, (hours % 12) + 12] : [hours];
}

/**
 * Offset that puts video 0:00 at the typed clock time. Without a date or
 * AM/PM, the reading closest to the log start wins, so a camera started a few
 * minutes after the logger (even across midnight) resolves the obvious way.
 */
export function offsetForClockAtVideoStart(text: string, logStartMs: number): number | null {
  const clock = parseClockTime(text);
  if (!clock) return null;
  const logDay = new Date(logStartMs);
  let best: number | null = null;
  for (const dayShift of [-1, 0, 1]) {
    for (const hour of candidateHours(clock)) {
      const at = new Date(logDay.getFullYear(), logDay.getMonth(), logDay.getDate() + dayShift, hour, clock.minutes);
      const ms = at.getTime() + clock.seconds * 1000;
      if (best == null || Math.abs(ms - logStartMs) < Math.abs(best - logStartMs)) best = ms;
    }
  }
  if (best == null || Math.abs(best - logStartMs) > DAY_MS) return null;
  return -(best - logStartMs) / 1000;
}

/** `6:01:45 PM`, with tenths only when the sync isn't on a whole second. */
export function formatClockAtVideoStart(offsetSec: number, logStartMs: number): string {
  const tenths = Math.round((logStartMs - offsetSec * 1000) / 100);
  const at = new Date(Math.floor(tenths / 10) * 1000);
  const fraction = ((tenths % 10) + 10) % 10;
  const hour24 = at.getHours();
  const minutes = String(at.getMinutes()).padStart(2, '0');
  const seconds = String(at.getSeconds()).padStart(2, '0');
  const tail = fraction ? `${seconds}.${fraction}` : seconds;
  return `${hour24 % 12 || 12}:${minutes}:${tail} ${hour24 >= 12 ? 'PM' : 'AM'}`;
}
