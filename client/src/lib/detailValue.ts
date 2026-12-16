/** Event types and weather a person types themselves. The same rules as the backend
 *  (sanitize.py) and the team server (sessions_api.py). */

export const MAX_CHOICE_LENGTH = 40;

const ALLOWED = /^[\p{L}\p{N}][\p{L}\p{N}_ \-./&()+']*$/u;

export const CHOICE_RULE = `Start with a letter or number. Use letters, numbers, spaces and - _ . / & ( ) + ' (up to ${MAX_CHOICE_LENGTH}).`;

/** Why a typed value can't be used, or null if it can. Blank is not judged here. */
export function choiceError(value: string): string | null {
  const text = value.trim();
  return !text || (text.length <= MAX_CHOICE_LENGTH && ALLOWED.test(text)) ? null : CHOICE_RULE;
}

/** The fixed list, then other values in use. Different capitals are not a different value. */
export function withOwnValues(fixed: readonly string[], values: (string | null | undefined)[]): string[] {
  const out = [...fixed];
  const seen = new Set(out.map(v => v.toLowerCase()));
  const own = values.map(v => (v || '').trim()).filter(Boolean).sort((a, b) => a.localeCompare(b));
  for (const value of own) {
    if (seen.has(value.toLowerCase())) continue;
    seen.add(value.toLowerCase());
    out.push(value);
  }
  return out;
}
