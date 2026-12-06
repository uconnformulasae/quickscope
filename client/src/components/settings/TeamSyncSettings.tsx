import { useCallback, useEffect, useRef, useState } from 'react';
import {
  clearSyncNotices, getSettings, getSyncStatus, pollSignIn, signOutOfTeam, startSignIn, updateSettings,
  type DeviceCode, type SyncStatus,
} from '../../lib/api';
import { DeletedSessions } from './DeletedSessions';

interface TeamSyncSettingsProps {
  /** Milliseconds per second of sign-in polling interval. Only tests change this. */
  msPerSecond?: number;
  /** How often the status line refreshes while this section is on screen. */
  statusRefreshMs?: number;
}

const labelCls = 'block text-xs text-muted-foreground mb-1';
const inputCls = 'w-full px-3 py-2 rounded-md text-sm bg-muted/30 border border-border text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary/50';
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

/** "Team sync" section of the Settings dialog: server address, GitHub sign-in, status. */
export function TeamSyncSettings({ msPerSecond = 1000, statusRefreshMs = 5000 }: TeamSyncSettingsProps) {
  const [address, setAddress] = useState('');
  const [status, setStatus] = useState<SyncStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [device, setDevice] = useState<DeviceCode | null>(null);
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
    getSettings()
      .then((s) => { if (alive.current && typeof s?.sync_server_url === 'string') setAddress(s.sync_server_url); })
      .catch(() => {});
    refreshStatus();
    const interval = setInterval(refreshStatus, statusRefreshMs);
    return () => {
      alive.current = false;
      pollRun.current += 1;
      if (pollTimer.current) clearTimeout(pollTimer.current);
      clearInterval(interval);
    };
  }, [refreshStatus, statusRefreshMs]);

  const saveAddress = async () => {
    setError(null);
    setSaving(true);
    try {
      const saved = await updateSettings({ sync_server_url: address });
      if (typeof saved.sync_server_url === 'string') setAddress(saved.sync_server_url);
      await refreshStatus();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save the address');
    } finally {
      setSaving(false);
    }
  };

  const stopSignIn = () => {
    pollRun.current += 1;
    if (pollTimer.current) clearTimeout(pollTimer.current);
    setDevice(null);
  };

  const beginSignIn = async () => {
    setError(null);
    let code: DeviceCode;
    try {
      code = await startSignIn();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not start sign-in');
      return;
    }
    if (!alive.current) return;
    const run = ++pollRun.current;
    setDevice(code);

    const poll = async (deviceCode: string, interval: number) => {
      pollTimer.current = setTimeout(async () => {
        if (run !== pollRun.current) return;
        try {
          const result = await pollSignIn(deviceCode, interval);
          if (run !== pollRun.current) return;
          if (result.status === 'pending') return poll(deviceCode, result.interval);
          setDevice(null);
          if (result.status === 'error') setError(result.error);
          await refreshStatus();
        } catch (err) {
          if (run !== pollRun.current) return;
          setDevice(null);
          setError(err instanceof Error ? err.message : 'Sign-in failed');
        }
      }, interval * msPerSecond);
    };
    poll(code.device_code, code.interval);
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
        <div>
          <label className={labelCls} htmlFor="team-server-address">Team server address</label>
          <div className="flex gap-2">
            <input
              id="team-server-address"
              aria-label="Team server address"
              type="text"
              value={address}
              onChange={(e) => setAddress(e.target.value)}
              placeholder="https://sync.example.org"
              className={inputCls}
            />
            <button type="button" onClick={saveAddress} disabled={saving} className={`${buttonCls} whitespace-nowrap`}>
              Set address
            </button>
          </div>
        </div>

        {status && !status.configured && (
          <p className="text-xs text-muted-foreground">Not set up. Enter your team server address to start syncing.</p>
        )}

        {status?.configured && !status.signed_in && !device && (
          <div className="flex items-center gap-3">
            <p className="text-xs text-muted-foreground flex-1">Not signed in. You can still use QuickScope on its own.</p>
            <button type="button" onClick={beginSignIn} className={buttonCls}>Sign in with GitHub</button>
          </div>
        )}

        {device && (
          <div className="rounded-md border border-border bg-muted/30 px-3 py-3 space-y-2">
            <p className="text-xs text-muted-foreground">
              Go to{' '}
              <a href={device.verification_uri} target="_blank" rel="noreferrer" className="text-primary-text underline">
                {device.verification_uri.replace(/^https?:\/\//, '')}
              </a>{' '}
              and enter this code:
            </p>
            <p className="font-mono text-lg tracking-widest text-foreground">{device.user_code}</p>
            <div className="flex items-center justify-between">
              <p className="text-[11px] text-muted-foreground">Waiting for you to finish on GitHub…</p>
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
