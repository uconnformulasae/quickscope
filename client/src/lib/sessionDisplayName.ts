import type { LocalSession } from './api';

/** The log files the app reads. `ACCEPT` spells both cases because a file
 *  picker matches `accept` extensions literally. */
const LOG_FILE_RE = /\.(xrk|xrz)$/i;
export const LOG_FILE_ACCEPT = '.xrk,.xrz,.XRK,.XRZ';
export const isLogFileName = (name: string) => LOG_FILE_RE.test(name);

/** Filename without extension. */
export function pathStem(filename: string): string {
  const dot = filename.lastIndexOf('.');
  return dot > 0 ? filename.slice(0, dot) : filename;
}

/** Label shown in the session browser list (matches SessionBrowser UI). */
export function quickscopeSessionDisplayName(
  session: Pick<LocalSession, 'aim_session_id' | 'filename'>,
): string {
  const id = session.aim_session_id?.trim();
  if (id) return id;
  return session.filename;
}

/** Base name for exported `.xrk` / `_export.csv` files (no extension). */
export function quickscopeSessionExportBaseName(displayName: string): string {
  const trimmed = displayName.trim();
  if (!trimmed) return 'export';
  return trimmed.replace(LOG_FILE_RE, '') || trimmed;
}

/** `s` with runs of characters unsafe in file names turned into single
 *  dashes and leading/trailing dashes and dots trimmed. May be empty. */
export function sanitizeFilePart(s: string): string {
  return s
    .replace(/[^A-Za-z0-9._+-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '');
}

export function sanitizeExportFilePart(name: string): string {
  return sanitizeFilePart(name) || 'export';
}

export function quickscopeSessionExportFileBase(
  session: Pick<LocalSession, 'aim_session_id' | 'filename'>,
): string {
  return sanitizeExportFilePart(
    quickscopeSessionExportBaseName(quickscopeSessionDisplayName(session)),
  );
}
