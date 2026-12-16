import { useState } from 'react';
import { listDeletedSessions, restoreDeletedSession, type DeletedSession } from '../../lib/api';

const quietButtonCls = 'px-3 py-1.5 rounded-md text-xs text-muted-foreground border border-border hover:text-foreground hover:bg-muted/50 transition-colors disabled:opacity-50';

function describe(s: DeletedSession): string {
  const when = new Date(s.deleted_at);
  const date = Number.isNaN(when.getTime()) ? s.deleted_at : when.toLocaleDateString();
  return [s.track_name, s.driver_name, `deleted ${date}`].filter(Boolean).join(' · ');
}

/** Admins only: sessions deleted for the team, each with a way back. */
export function DeletedSessions() {
  const [rows, setRows] = useState<DeletedSession[] | null>(null);   // null: the list is closed
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const toggle = async () => {
    setError(null);
    setMessage(null);
    if (rows) {
      setRows(null);
      return;
    }
    setBusy('list');
    try {
      setRows(await listDeletedSessions());
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not list deleted sessions');
    } finally {
      setBusy(null);
    }
  };

  const restore = async (session: DeletedSession) => {
    setError(null);
    setMessage(null);
    setBusy(session.sha256);
    try {
      await restoreDeletedSession(session.sha256);
      setRows((current) => current && current.filter((r) => r.sha256 !== session.sha256));
      setMessage(`Restored ${session.filename}. It rejoins the team library at the next sync.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not restore the session');
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="space-y-2">
      <button type="button" onClick={toggle} disabled={busy === 'list'} className={quietButtonCls}>
        {rows ? 'Hide deleted sessions' : 'Show deleted sessions'}
      </button>
      {rows && rows.length === 0 && <p className="text-xs text-muted-foreground">Nothing has been deleted.</p>}
      {rows && rows.length > 0 && (
        <ul className="max-h-48 overflow-y-auto rounded-md border border-border divide-y divide-border">
          {rows.map((s) => (
            <li key={s.sha256} className="flex items-center gap-3 px-3 py-2">
              <div className="flex-1 min-w-0">
                <p className="text-xs text-foreground truncate">{s.filename}</p>
                <p className="text-[11px] text-muted-foreground truncate">{describe(s)}</p>
              </div>
              {s.restorable ? (
                <button
                  type="button"
                  aria-label={`Restore ${s.filename}`}
                  onClick={() => restore(s)}
                  disabled={busy !== null}
                  className={quietButtonCls}
                >
                  Restore
                </button>
              ) : (
                <span className="text-[11px] text-muted-foreground">File no longer on the server</span>
              )}
            </li>
          ))}
        </ul>
      )}
      {message && <p role="status" className="text-xs text-foreground">{message}</p>}
      {error && <p role="alert" className="text-xs text-red-500 dark:text-red-400">{error}</p>}
    </div>
  );
}
