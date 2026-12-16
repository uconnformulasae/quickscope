/** A JSON object kept in localStorage, read defensively because users and old builds can leave anything there. */

export function readStoredRecord<T>(storageKey: string, sanitize: (raw: unknown) => T | null): Record<string, T> {
  try {
    const raw = localStorage.getItem(storageKey);
    const parsed: unknown = raw ? JSON.parse(raw) : {};
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const entries: [string, T][] = [];
    for (const [key, value] of Object.entries(parsed)) {
      const clean = sanitize(value);
      if (clean != null) entries.push([key, clean]);
    }
    return Object.fromEntries(entries);
  } catch (err) {
    console.error(`Saved ${storageKey} is unreadable, using defaults:`, err);
    return {};
  }
}

export function writeStoredRecord(storageKey: string, value: Record<string, unknown>): void {
  try {
    localStorage.setItem(storageKey, JSON.stringify(value));
  } catch (err) {
    console.error(`Failed to save ${storageKey}:`, err);
  }
}
