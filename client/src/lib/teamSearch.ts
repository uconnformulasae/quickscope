/** Search over the team database's details: cleaning, matching and suggestions. All plain text. */
import type { LocalSession } from './api';

const MAX_LENGTH = 100;
const MAX_WORDS = 8;
const MAX_SUGGESTIONS = 8;

// The same ranges as _INVISIBLE_RE in backend/sanitize.py: control, zero-width and bidi characters.
const INVISIBLE = /[\x00-\x1f\x7f-\x9f\u200b-\u200f\u2028-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g;

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june',
  'july', 'august', 'september', 'october', 'november', 'december'];

/** What may sit in a search box. A trailing space is kept so typing the next word works. */
export function sanitizeSearch(raw: string): string {
  return raw
    .replace(/[\t\r\n]/g, ' ')
    .replace(INVISIBLE, '')
    .replace(/\s+/g, ' ')
    .replace(/^ /, '')
    .slice(0, MAX_LENGTH);
}

export function searchWords(query: string): string[] {
  return sanitizeSearch(query).toLowerCase().split(' ').filter(Boolean).slice(0, MAX_WORDS);
}

function dateText(iso: string | null): string {
  const day = (iso || '').slice(0, 10);
  return day ? `${day} ${MONTHS[Number(day.slice(5, 7)) - 1] ?? ''}` : '';
}

/** Every word must appear somewhere in the session's details. */
export function matchesSearch(s: LocalSession, words: string[]): boolean {
  const text = [s.filename, s.event_type, s.track_name, s.driver_name, s.vehicle_name, s.weather, s.notes,
    s.uploaded_by, s.aim_session_id, dateText(s.recorded_at)]
    .map(v => v || '').join('\n').toLowerCase();
  return words.every(w => text.includes(w));
}

export interface Suggestion {
  value: string;
  field: 'File' | 'Event' | 'Track' | 'Driver' | 'Car' | 'Weather' | 'Uploaded by';
}

const SUGGEST_FROM: [Suggestion['field'], (s: LocalSession) => string | null | undefined][] = [
  ['Event', s => s.event_type],
  ['Track', s => s.track_name],
  ['Driver', s => s.driver_name],
  ['Car', s => s.vehicle_name],
  ['Weather', s => s.weather],
  ['Uploaded by', s => s.uploaded_by],
  ['File', s => s.filename],
];

/** Known values that contain the word being typed; those starting with it come first. */
export function suggest(sessions: LocalSession[], query: string): Suggestion[] {
  const clean = sanitizeSearch(query).toLowerCase();
  const last = clean.slice(clean.lastIndexOf(' ') + 1);
  if (!last) return [];
  const starts: Suggestion[] = [];
  const contains: Suggestion[] = [];
  const seen = new Set<string>();
  for (const [field, pick] of SUGGEST_FROM) {
    for (const s of sessions) {
      const value = (pick(s) || '').trim();
      const lower = value.toLowerCase();
      const key = `${field}\n${lower}`;
      if (!lower.includes(last) || seen.has(key)) continue;
      seen.add(key);
      (lower.startsWith(last) ? starts : contains).push({ value, field });
    }
  }
  return [...starts, ...contains].slice(0, MAX_SUGGESTIONS);
}

/** Swap the typed words that the value covers for the value itself. */
export function applySuggestion(query: string, value: string): string {
  const words = sanitizeSearch(query).split(' ').filter(Boolean);
  const lower = value.toLowerCase();
  while (words.length > 0 && lower.includes(words[words.length - 1].toLowerCase())) words.pop();
  return sanitizeSearch(`${[...words, value].join(' ')} `);
}
