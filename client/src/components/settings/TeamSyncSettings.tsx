import { useCallback, useEffect, useRef, useState } from 'react';
import {
  clearSyncNotices, getSyncStatus, pollSignIn, signOutOfTeam, startSignIn,
  type SignInStart, type SyncStatus,
} from '../../lib/api';
import { DeletedSessions } from './DeletedSessions';

interface TeamSyncSettingsProps {
  /** Milliseconds per second of sign-in polling interval. Only tests change this. */
  msPerSecond?: number;
  /** How often the status line refreshes while this section is on screen. */
  statusRefreshMs?: number;
}

const buttonCls = 'px-3 py-1.5 rounded-md text-xs font-medium bg-primary text-primary-foreground hover:bg-primary/90 transition-colors disabled:opacity-50';
const quietButtonCls = 'px-3 py-1.5 rounded-md text-xs text-muted-foreground border border-border hover:text-foreground hover:bg-muted/50 transition-colors';

function isStatus(value: unknown): value is SyncStatus {
  return !!value && typeof (value as SyncStatus).configured === 'boolean' && typeof (value as SyncStatus).state === 'string';
}

function formatWhen(iso: string | null): string {
  if (!iso) return 'not yet';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString();
}

/** "Team sync" section of the Settings dialog: UConn NetID sign-in and status. The team server
 *  address is built in (backend settings), so there is nothing to type. */
export function TeamSyncSettings({ msPerSecond = 1000, statusRefreshMs = 5000 }: TeamSyncSettingsProps) {
  const [status, setStatus] = useState<SyncStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [signIn, setSignIn] = useState<SignInStart | null>(null);
  const alive = useRef(true);
  const pollTimer = useRef<ReturnType<typeof setTimeout>>();
  const pollRun = useRef(0);          // bumped to cancel an in-flight sign-in

  const refreshStatus = useCallback(async () => {
    try {
      const next = await getSyncStatus();
      if (alive.current && isStatus(next)) setStatus(next);
    } catch {
      /* the section stays usable without a status line */
    }
  }, []);

  useEffect(() => {
    alive.current = true;
    refreshStatus();
    const interval = setInterval(refreshStatus, statusRefreshMs);
    return () => {
      alive.current = false;
      pollRun.current += 1;
      if (pollTimer.current) clearTimeout(pollTimer.current);
      clearInterval(interval);
    };
  }, [refreshStatus, statusRefreshMs]);

  const stopSignIn = () => {
    pollRun.current += 1;
    if (pollTimer.current) clearTimeout(pollTimer.current);
    setSignIn(null);
  };

  const beginSignIn = async () => {
    setError(null);
    let started: SignInStart;
    try {
      started = await startSignIn();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not start sign-in');
      return;
    }
    if (!alive.current) return;
    const run = ++pollRun.current;
    setSignIn(started);
    window.open(started.login_url, '_blank', 'noopener');     // the link below is there if this is blocked

    const poll = (interval: number) => {
      pollTimer.current = setTimeout(async () => {
        if (run !== pollRun.current) return;
        try {
          const result = await pollSignIn(started.state);
          if (run !== pollRun.current) return;
          if (result.status === 'pending') return poll(result.interval);
          setSignIn(null);
          if (result.status === 'error') setError(result.error);
          await refreshStatus();
        } catch (err) {
          if (run !== pollRun.current) return;
          setSignIn(null);
          setError(err instanceof Error ? err.message : 'Sign-in failed');
        }
      }, interval * msPerSecond);
    };
    poll(started.interval);
  };

  const signOut = async () => {
    setError(null);
    try {
      await signOutOfTeam();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Sign-out failed');
    }
    await refreshStatus();
  };

  const dismissNotices = async () => {
    try {
      await clearSyncNotices();
    } catch {
      /* they will reappear on the next refresh */
    }
    await refreshStatus();
  };

  return (
    <section data-testid="team-sync-settings">
      <h3 className="text-xs font-semibold text-muted-foreground uppercase tracking-wider mb-2">Team sync</h3>
      <div className="space-y-3">
        {status && !status.configured && (
          <p className="text-xs text-muted-foreground">Team sync is not set up on this computer.</p>
        )}

        {status?.configured && !status.signed_in && !signIn && (
          <div className="flex items-center gap-3">
            <p className="text-xs text-muted-foreground flex-1">Not signed in. You can still use QuickScope on its own.</p>
            <button type="button" onClick={beginSignIn} className={buttonCls}>Sign in with UConn NetID</button>
          </div>
        )}

        {signIn && (
          <div className="rounded-md border border-border bg-muted/30 px-3 py-3 space-y-2">
            <p className="text-xs text-muted-foreground">
              Log in with your NetID in the browser window that just opened. If it didn't open,{' '}
              <a href={signIn.login_url} target="_blank" rel="noreferrer" className="text-primary-text underline">
                open the UConn login
              </a>.
            </p>
            <div className="flex items-center justify-between">
              <p className="text-[11px] text-muted-foreground">Waiting for you to finish signing in…</p>
              <button type="button" onClick={stopSignIn} className={quietButtonCls}>Cancel</button>
            </div>
          </div>
        )}

        {status?.signed_in && status.user && (
          <div className="space-y-1">
            <div className="flex items-center gap-3">
              <p className="text-xs text-foreground flex-1">
                {`Signed in as ${status.user.login} (${status.user.role})`}
              </p>
              <button type="button" onClick={signOut} className={quietButtonCls}>Sign out</button>
            </div>
            {status.state === 'update_required' && (
              <p className="text-xs text-amber-600 dark:text-amber-400">Update QuickScope to keep syncing</p>
            )}
            {status.state === 'offline' && (
              <p className="text-xs text-muted-foreground">Can't reach the team server. It will keep trying.</p>
            )}
            {status.state === 'syncing' && <p className="text-xs text-muted-foreground">Syncing…</p>}
            <p className="text-[11px] text-muted-foreground">
              Last synced: {formatWhen(status.last_sync)}
              {status.queued_uploads > 0 && ` · ${status.queued_uploads} waiting to upload`}
            </p>
            {status.user.role === 'admin' && <div className="pt-2"><DeletedSessions /></div>}
          </div>
        )}

        {status && status.notices.length > 0 && (
          <div className="rounded-md border border-border bg-muted/30 px-3 py-2 space-y-1" role="status">
            {status.notices.map((n, i) => <p key={i} className="text-xs text-foreground">{n}</p>)}
            <button type="button" onClick={dismissNotices} className={`${quietButtonCls} mt-1`}>Dismiss</button>
          </div>
        )}

        {error && <p role="alert" className="text-xs text-red-500 dark:text-red-400">{error}</p>}
      </div>
    </section>
  );
}
