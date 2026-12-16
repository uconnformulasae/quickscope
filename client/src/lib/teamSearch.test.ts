import { describe, expect, it } from 'vitest';
import { applySuggestion, matchesSearch, sanitizeSearch, searchWords, suggest } from './teamSearch';
import type { LocalSession } from './api';

const run = {
  filename: 'run_012.xrk', event_type: 'Testing', track_name: 'Lime Rock', driver_name: 'Sam', vehicle_name: 'CT17',
  weather: 'Wet', notes: 'new log setup', uploaded_by: 'pat', aim_session_id: 'a_0012', recorded_at: '2026-12-09T10:00:00',
} as LocalSession;
const hit = (q: string) => matchesSearch(run, searchWords(q));

describe('teamSearch', () => {
  it('needs every word, in any order and field', () => {
    for (const q of ['testing', 'log', 'rock test', 'wet sam', 'run_012.xrk', 'dec 2026', 'december', '2026-12']) expect(hit(q)).toBe(true);
    expect(hit('testing dry')).toBe(false);
  });
  it('treats pattern characters as text', () => {
    for (const q of ['(', '.*', '[', '\\']) expect(hit(q)).toBe(false);
  });
  it('cleans input', () => {
    expect(sanitizeSearch('  te\u200bst\u202e\u0007   run ')).toBe('test run ');
    expect(sanitizeSearch('wet\ttrack\nlot')).toBe('wet track lot');
    expect(sanitizeSearch('a'.repeat(500))).toHaveLength(100);
    expect(searchWords('a b c d e f g h i j')).toHaveLength(8);
    expect(searchWords('   ')).toEqual([]);
  });
  it('suggests values that match the last word, without duplicates, at most 8', () => {
    expect(suggest([run, run], 'tes')).toContainEqual({ value: 'Testing', field: 'Event' });
    expect(suggest([run, run], 'tes').filter(s => s.value === 'Testing')).toHaveLength(1);
    expect(suggest([run], '')).toEqual([]);
    expect(suggest([run], 'tes ')).toEqual([]);
    const many = Array.from({ length: 20 }, (_, i) => ({ ...run, filename: `log${i}.xrk` }));
    expect(suggest(many, 'log')).toHaveLength(8);
  });
  it('replaces the typed words with the chosen value', () => {
    expect(applySuggestion('wet lime ro', 'Lime Rock')).toBe('wet Lime Rock ');
    expect(applySuggestion('tes', 'Testing')).toBe('Testing ');
  });
});
