import { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import {
  listSessions, loadSession, deleteSession,
  renameSession, getAimStatus, uploadFile, fetchUploadLog, fetchAimPullLog,
  fetchSessionFile, getSyncStatus, uploadToTeam, deleteForTeam, addToThisComputer, syncNow,
  patchSessionMetadata,
  type LocalSession, type SessionInfo, type AimStatus, type UploadLogEntry,
  type AimPullLogEntry, type SyncStatus, type SessionDetails,
} from '../lib/api';
import { TeamDatabase } from './TeamDatabase';
import { TeamLog } from './TeamLog';
import { UploadDetailsDialog, type DetailSuggestions } from './UploadDetailsDialog';
import { saveBlob } from '../lib/saveBlob';
import {
  pathStem,
  quickscopeSessionDisplayName,
  quickscopeSessionExportFileBase,
} from '../lib/sessionDisplayName';
import {
  RefreshCw, Wifi, WifiOff, Upload, Trash2,
  Download, Loader2, Radio,
  ChevronRight, Search, Settings, Pencil, Activity, FileClock, CloudUpload, CloudOff,
} from 'lucide-react';
import { AimSessionPicker } from './AimSessionPicker';
import { Presence } from '../lib/motion';
import { QuickScopeLogo } from './QuickScopeLogo';
import { ThemeToggle } from './ThemeToggle';
import { GPSThumbnail } from './GPSThumbnail';
import { ExportDialog } from './ExportDialog';
import { formatBytes, formatRate } from '../lib/format-bytes';
import { formatAgo } from '../lib/time-format';

interface SessionBrowserProps {
  onSessionLoaded: (
    info: SessionInfo,
    sessionId: string,
    fileName: string,
    source: LocalSession['source'],
    displayName: string,
  ) => void | Promise<void>;
  onOpenSettings: () => void;
  onOpenLive: (device: AimStatus['device']) => void;
  theme: 'dark' | 'light';
  onToggleTheme: () => void;
}

function formatDuration(seconds: number): string {
  if (!seconds || seconds <= 0) return '--:--';
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
}

const DAY_MS = 86_400_000;

function formatRelativeTime(iso: string): string {
  const elapsedMs = Date.now() - new Date(iso).getTime();
  return elapsedMs < DAY_MS ? formatAgo(elapsedMs) : new Date(iso).toLocaleString();
}

function formatDate(dateStr: string | null): string {
  if (!dateStr) return '';
  const d = new Date(dateStr);
  if (isNaN(d.getTime())) return dateStr;
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })
    + ' ' + d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
}

const SYNC_POLL_MS = 5000;

/** What the sync state looks like next to a session. */
const SYNC_BADGES: Record<string, { label: string; cls: string }> = {
  local_only: { label: 'Local only', cls: 'bg-muted text-muted-foreground' },
  queued: { label: 'Queued to upload', cls: 'bg-amber-500/15 text-amber-600 dark:text-amber-400' },
  synced: { label: 'Synced', cls: 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400' },
  edited: { label: 'Edited', cls: 'bg-primary/15 text-primary-text' },
  on_server: { label: 'On server', cls: 'bg-sky-500/15 text-sky-600 dark:text-sky-400' },
  missing: { label: 'Missing file', cls: 'bg-red-500/10 text-red-500 dark:text-red-400' },
  deleting: { label: 'Deleting', cls: 'bg-red-500/10 text-red-500 dark:text-red-400' },
};

/** The team server knows this session (so removing it here keeps it in the list). */
const isOnServer = (s: LocalSession) => s.remote_rev !== null && s.remote_rev !== undefined;

const SOURCE_CONFIG = {
  manual_upload: { icon: Upload, label: 'Uploaded' },
  aim_device: { icon: Radio, label: 'AiM' },
} as const;

function isAimLogFile(file: File): boolean {
  const name = file.name.toLowerCase();
  return name.endsWith('.xrk') || name.endsWith('.xrz');
}

/** Rendered height of the two-item export menu plus its gap, for choosing up/down. */
const EXPORT_MENU_HEIGHT_PX = 80;

export function SessionBrowser({ onSessionLoaded, onOpenSettings, onOpenLive, theme, onToggleTheme }: SessionBrowserProps) {
  const [sessions, setSessions] = useState<LocalSession[]>([]);
  const [sessionsLoading, setSessionsLoading] = useState(true);
  const [aimStatus, setAimStatus] = useState<AimStatus | null>(null);
  const [aimPickerOpen, setAimPickerOpen] = useState(false);
  const [loadingId, setLoadingId] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [syncStatus, setSyncStatus] = useState<SyncStatus | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [view, setView] = useState<'mine' | 'team' | 'log'>('mine');
  const [uploadIds, setUploadIds] = useState<string[] | null>(null);    // the upload form is open for these
  const [editing, setEditing] = useState<LocalSession | null>(null);    // a team session's details being edited
  const [adding, setAdding] = useState<Set<string>>(new Set());
  const [added, setAdded] = useState(0);                                 // logs just added from the team database
  const [refreshing, setRefreshing] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const lastSyncRef = useRef<string | null | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const [isDragOver, setIsDragOver] = useState(false);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [uploadProgress, setUploadProgress] = useState<{
    loaded: number; total: number; ratePerSec: number;
    fileName: string; position: number; count: number;
  } | null>(null);
  const [uploadLog, setUploadLog] = useState<UploadLogEntry[]>([]);
  const [aimPullLog, setAimPullLog] = useState<AimPullLogEntry[]>([]);
  const [showActivityLog, setShowActivityLog] = useState(false);
  const [activityTab, setActivityTab] = useState<'uploads' | 'aim'>('uploads');
  const fileInputRef = useRef<HTMLInputElement>(null);
  const renameInputRef = useRef<HTMLInputElement>(null);
  // Enter commits and then the input's blur fires too; only the first counts.
  const renameDoneRef = useRef(false);
  const exportMenuRef = useRef<HTMLDivElement>(null);
  const [exportMenuSessionId, setExportMenuSessionId] = useState<string | null>(null);
  const [isExportMenuAbove, setIsExportMenuAbove] = useState(false);
  const [exportBusyId, setExportBusyId] = useState<string | null>(null);
  const [csvExport, setCsvExport] = useState<{
    sessionId: string;
    fileName: string;
    exportBaseName: string;
    channels: { id: number; name: string; units: string; sampleCount: number }[];
  } | null>(null);

  const refreshSessions = useCallback(async () => {
    try {
      const list = await listSessions();
      setSessions(list);
    } catch (e) {
      console.error('Failed to list sessions:', e);
    } finally {
      setSessionsLoading(false);
    }
  }, []);

  const checkAimStatus = useCallback(async () => {
    try {
      const status = await getAimStatus();
      setAimStatus(status);
    } catch {
      setAimStatus(null);
    }
  }, []);

  useEffect(() => {
    refreshSessions();
    checkAimStatus();
    const interval = setInterval(checkAimStatus, 10000);
    return () => clearInterval(interval);
  }, [refreshSessions, checkAimStatus]);

  // Team sync: shown only when a server address is set. Not set up means no timers at all;
  // regaining focus re-checks, so setting it up in Settings shows up without polling.
  const refreshSyncStatus = useCallback(async () => {
    try {
      const next = await getSyncStatus();
      if (!next || typeof next.configured !== 'boolean') {
        setSyncStatus(null);
        return;
      }
      setSyncStatus(next);
      if (lastSyncRef.current !== undefined && next.last_sync !== lastSyncRef.current) refreshSessions();
      lastSyncRef.current = next.last_sync;
    } catch {
      // One failed check changes nothing: the last answer stands, so nobody is thrown out of a
      // team tab. With no answer yet (an older backend) there is still nothing to show.
    }
  }, [refreshSessions]);

  useEffect(() => {
    refreshSyncStatus();
    const onFocus = () => {
      // Back in QuickScope: look for teammates' uploads now rather than at the next check.
      if (syncSignedInRef.current) syncNow().catch(() => {});
      refreshSyncStatus();
    };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [refreshSyncStatus]);

  const syncConfigured = syncStatus?.configured === true;
  const syncSignedInRef = useRef(false);
  syncSignedInRef.current = syncConfigured && syncStatus?.signed_in === true;
  useEffect(() => {
    if (!syncConfigured) return;
    const interval = setInterval(refreshSyncStatus, SYNC_POLL_MS);
    return () => clearInterval(interval);
  }, [syncConfigured, refreshSyncStatus]);

  // The team log is for admins: leave it if that stops being true.
  const isAdmin = syncStatus?.signed_in === true && syncStatus.user?.role === 'admin';
  useEffect(() => {
    if (view === 'log' && !isAdmin) setView('mine');
  }, [view, isAdmin]);

  const hasIndexingSessions = sessions.some(s => s.index_status === 'pending');
  useEffect(() => {
    if (!hasIndexingSessions) return;
    const interval = setInterval(refreshSessions, 1500);
    return () => clearInterval(interval);
  }, [hasIndexingSessions, refreshSessions]);

  useEffect(() => {
    if (!exportMenuSessionId) return;
    const onDocumentMouseDown = (event: MouseEvent) => {
      if (exportMenuRef.current?.contains(event.target as Node)) return;
      setExportMenuSessionId(null);
    };
    document.addEventListener('mousedown', onDocumentMouseDown);
    return () => document.removeEventListener('mousedown', onDocumentMouseDown);
  }, [exportMenuSessionId]);

  const handleAimPickerDownloaded = useCallback(() => {
    refreshSessions();
  }, [refreshSessions]);

  // The backend has one active session, and channel data is fetched from
  // whichever that is. Two loads in flight can pair one session's metadata
  // with another's data, so a second load waits until the first has finished
  // (including the app building the session, hence the awaits below).
  const loadBusyRef = useRef(false);
  // Picked or dropped logs wait here and upload one at a time. A second batch
  // joins the tail instead of being dropped or sent in parallel.
  const uploadQueueRef = useRef<File[]>([]);
  const uploadDrainingRef = useRef(false);

  const handleSessionClick = useCallback(async (session: LocalSession) => {
    if (loadBusyRef.current) return;
    loadBusyRef.current = true;
    setLoadingId(session.id);
    setError(null);
    try {
      const info = await loadSession(session.id);
      await onSessionLoaded(
        info,
        session.id,
        session.filename,
        session.source,
        quickscopeSessionDisplayName(session),
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Load failed');
    } finally {
      loadBusyRef.current = false;
      setLoadingId(null);
    }
  }, [onSessionLoaded]);

  const openExportMenu = useCallback((e: React.MouseEvent, sessionId: string) => {
    e.stopPropagation();
    // The list scrolls, so a menu dropping below its bottom edge would be cut off.
    const button = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const list = document.getElementById('session-list-scroll')?.getBoundingClientRect();
    const spaceBelow = (list?.bottom ?? window.innerHeight) - button.bottom;
    setIsExportMenuAbove(spaceBelow < EXPORT_MENU_HEIGHT_PX);
    setExportMenuSessionId(prev => (prev === sessionId ? null : sessionId));
  }, []);

  const handleExportCsv = useCallback(async (e: React.MouseEvent, session: LocalSession) => {
    e.stopPropagation();
    setExportMenuSessionId(null);
    // Reading the channel list makes this the backend's active session too.
    if (loadBusyRef.current) return;
    loadBusyRef.current = true;
    setExportBusyId(session.id);
    setError(null);
    try {
      const info = await loadSession(session.id);
      const channels = info.channels
        .filter(ch => ch.sampleCount > 0)
        .map(ch => ({
          id: ch.index,
          name: ch.name,
          units: ch.units,
          sampleCount: ch.sampleCount,
        }));
      if (channels.length === 0) {
        setError('No channels with data to export');
        return;
      }
      setCsvExport({
        sessionId: session.id,
        fileName: session.filename,
        exportBaseName: quickscopeSessionExportFileBase(session),
        channels,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Export failed');
    } finally {
      loadBusyRef.current = false;
      setExportBusyId(null);
    }
  }, []);

  const handleExportXrk = useCallback(async (e: React.MouseEvent, session: LocalSession) => {
    e.stopPropagation();
    setExportMenuSessionId(null);
    setExportBusyId(session.id);
    setError(null);
    try {
      const { blob } = await fetchSessionFile(session.id);
      await saveBlob(blob, `${quickscopeSessionExportFileBase(session)}.xrk`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Download failed');
    } finally {
      setExportBusyId(null);
    }
  }, []);

  // "Delete" for a session only on this laptop; "Remove from this laptop" for one the team
  // server also has (it stays in the list and downloads again when opened). Both are local.
  const handleDelete = useCallback(async (e: React.MouseEvent, session: LocalSession) => {
    e.stopPropagation();
    const message = isOnServer(session)
      ? `Remove the file from this laptop? "${session.aim_session_id || session.filename}" stays on the team server and you can download it again.`
      : 'Delete this session from local storage?';
    if (!window.confirm(message)) return;
    try {
      await deleteSession(session.id);
      await refreshSessions();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Delete failed');
    }
  }, [refreshSessions]);

  // Deleting for the team (admins only) never deletes anybody's local file.
  const handleDeleteForTeam = useCallback(async (e: React.MouseEvent | undefined, session: LocalSession) => {
    e?.stopPropagation();
    const name = session.aim_session_id || session.filename;
    if (!window.confirm(
      `Delete "${name}" for the whole team? It is removed from the team library. Laptops that have the file keep it, listed as Local only.`,
    )) return;
    try {
      await deleteForTeam(session.id);
      await refreshSessions();
      refreshSyncStatus();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not delete for the team');
    }
  }, [refreshSessions, refreshSyncStatus]);

  // Uploading opens the details form first; the upload is queued when the form is sent.
  const requestUpload = useCallback((ids: string[]) => {
    if (ids.length === 0) return;
    setError(null);
    setUploadIds(ids);
  }, []);

  const submitUpload = useCallback(async (details: SessionDetails) => {
    const ids = uploadIds ?? [];
    const result = await uploadToTeam(ids, details);     // a refusal stays in the form
    setUploadIds(null);
    setSelected(new Set());
    if (result.skipped.length > 0) {
      const n = result.skipped.length;
      setNotice(`${n} session${n === 1 ? '' : 's'} couldn't be queued for upload (the file may not be on this laptop).`);
    }
    await refreshSessions();
    refreshSyncStatus();
  }, [uploadIds, refreshSessions, refreshSyncStatus]);

  const submitEdit = useCallback(async (details: SessionDetails) => {
    if (!editing) return;
    const changes = Object.fromEntries(
      Object.entries(details).filter(([k, v]) => (editing as unknown as Record<string, unknown>)[k] !== v),
    ) as Partial<SessionDetails>;
    if (Object.keys(changes).length > 0) await patchSessionMetadata(editing.id, changes);
    setEditing(null);
    await refreshSessions();
  }, [editing, refreshSessions]);

  const refreshTeam = useCallback(async () => {
    setRefreshing(true);
    setError(null);
    try {
      await syncNow();
      await new Promise(r => setTimeout(r, 1500));      // a pass usually takes well under this
      await refreshSessions();
      await refreshSyncStatus();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not check the team server');
    } finally {
      setRefreshing(false);
    }
  }, [refreshSessions, refreshSyncStatus]);

  // One at a time; a failure is reported and the rest still download.
  const addHere = useCallback(async (ids: string[]) => {
    setAdding(prev => new Set([...prev, ...ids]));
    setError(null);
    setAdded(0);
    let done = 0;
    for (const id of ids) {
      try {
        await addToThisComputer(id);
        done += 1;
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Could not download the session');
      }
      await refreshSessions();
      setAdding(prev => { const next = new Set(prev); next.delete(id); return next; });
    }
    setAdded(done);
  }, [refreshSessions]);

  const suggestions = useMemo<DetailSuggestions>(() => {
    const unique = (pick: (s: LocalSession) => string | undefined) =>
      [...new Set(sessions.map(s => (pick(s) || '').trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b));
    return {
      tracks: unique(s => s.track_name), drivers: unique(s => s.driver_name), cars: unique(s => s.vehicle_name),
      eventTypes: unique(s => s.event_type), weathers: unique(s => s.weather),
    };
  }, [sessions]);

  const toggleSelected = useCallback((sessionId: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(sessionId)) next.delete(sessionId);
      else next.add(sessionId);
      return next;
    });
  }, []);

  const startRename = useCallback((e: React.MouseEvent, session: LocalSession) => {
    e.stopPropagation();
    renameDoneRef.current = false;
    setRenamingId(session.id);
    setRenameValue(session.aim_session_id || pathStem(session.filename));
    setTimeout(() => renameInputRef.current?.select(), 0);
  }, []);

  const submitRename = useCallback(async () => {
    if (renameDoneRef.current) return;
    renameDoneRef.current = true;
    const id = renamingId;
    const value = renameValue.trim();
    setRenamingId(null);
    if (!id || !value) return;
    const current = sessions.find(s => s.id === id);
    if (current && value === (current.aim_session_id || pathStem(current.filename))) return;
    try {
      await renameSession(id, value);
      await refreshSessions();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Rename failed');
    }
  }, [renamingId, renameValue, sessions, refreshSessions]);

  const drainUploadQueue = useCallback(async () => {
    if (uploadDrainingRef.current) return;
    uploadDrainingRef.current = true;
    loadBusyRef.current = true;
    const failures: string[] = [];
    let last: {
      info: SessionInfo;
      sessionId: string;
      fileName: string;
      source: LocalSession['source'];
      displayName: string;
    } | null = null;
    try {
      setError(null);
      let completed = 0;
      while (uploadQueueRef.current.length > 0) {
        const file = uploadQueueRef.current.shift()!;
        const position = completed + 1;
        const progressFor = (loaded: number, total: number, ratePerSec: number) => ({
          loaded,
          total,
          ratePerSec,
          fileName: file.name,
          position,
          count: position + uploadQueueRef.current.length,
        });
        setLoadingId('upload');
        setUploadProgress(progressFor(0, file.size, 0));
        try {
          const info = await uploadFile(file, (p) => {
            setUploadProgress(progressFor(p.loaded, p.total, p.ratePerSec));
          });
          completed += 1;
          const updated = await listSessions();
          setSessions(updated);
          const newest = info.sessionId
            ? updated.find(s => s.id === info.sessionId)
            : updated.find(s => s.filename === file.name);
          if (newest) {
            last = {
              info,
              sessionId: newest.id,
              fileName: file.name,
              source: newest.source,
              displayName: quickscopeSessionDisplayName(newest),
            };
          } else if (info.sessionId) {
            last = {
              info,
              sessionId: info.sessionId,
              fileName: file.name,
              source: 'manual_upload',
              displayName: pathStem(file.name),
            };
          }
        } catch (err) {
          const message = err instanceof Error ? err.message : 'Upload failed';
          failures.push(`${file.name}: ${message}`);
          setError(failures.join('; '));
        }
      }
      // Open once, after the queue drains. Opening each file would leave this
      // screen and abandon anything still waiting.
      if (last) {
        try {
          await onSessionLoaded(last.info, last.sessionId, last.fileName, last.source, last.displayName);
        } catch (err) {
          failures.push(err instanceof Error ? err.message : 'Load failed');
          setError(failures.join('; '));
        }
      }
    } finally {
      uploadDrainingRef.current = false;
      loadBusyRef.current = false;
      setLoadingId(null);
      setUploadProgress(null);
    }
    if (uploadQueueRef.current.length > 0) void drainUploadQueue();
  }, [onSessionLoaded]);

  const enqueueUploads = useCallback((fileList: Iterable<File>) => {
    const accepted = Array.from(fileList).filter(isAimLogFile);
    if (accepted.length === 0) return;
    uploadQueueRef.current.push(...accepted);
    setUploadProgress((prev) => (
      prev ? { ...prev, count: prev.position + uploadQueueRef.current.length } : prev
    ));
    void drainUploadQueue();
  }, [drainUploadQueue]);

  const handleDrop = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    setIsDragOver(false);
    if (e.dataTransfer.files?.length) enqueueUploads(e.dataTransfer.files);
  }, [enqueueUploads]);

  // My sessions: what is on this computer. Team sessions not added here live in the Team database tab.
  const localSessions = useMemo(() => sessions.filter(s => s.sync_state !== 'on_server'), [sessions]);

  const sortedSessions = useMemo(() => {
    const filtered = localSessions.filter(s => {
      if (!search) return true;
      const q = search.toLowerCase();
      return (
        s.filename.toLowerCase().includes(q) ||
        s.track_name?.toLowerCase().includes(q) ||
        s.driver_name?.toLowerCase().includes(q) ||
        s.vehicle_name?.toLowerCase().includes(q) ||
        s.aim_session_id?.toLowerCase().includes(q) ||
        s.notes?.toLowerCase().includes(q)
      );
    });
    return filtered.sort((a, b) => {
      const da = a.recorded_at || a.created_at;
      const db = b.recorded_at || b.created_at;
      return db.localeCompare(da);
    });
  }, [localSessions, search]);

  // Month groups ("October 2026") so a long history reads like a calendar,
  // not one undifferentiated list. Order within and across groups is unchanged.
  const sessionGroups = useMemo(() => {
    const groups: { label: string; items: typeof sortedSessions }[] = [];
    for (const s of sortedSessions) {
      const d = new Date(s.recorded_at || s.created_at);
      const label = isNaN(d.getTime()) ? 'Undated' : d.toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
      const last = groups[groups.length - 1];
      if (last && last.label === label) last.items.push(s);
      else groups.push({ label, items: [s] });
    }
    return groups;
  }, [sortedSessions]);

  return (
    <div
      className="flex flex-col h-full bg-background"
      onDragOver={e => { e.preventDefault(); setIsDragOver(true); }}
      onDragLeave={() => setIsDragOver(false)}
      onDrop={handleDrop}
    >
      {/* Toolbar — one bar, every action visible. Views leads: it's the
          trackside entry point. Status colors mean status only (green = AiM
          reachable); the Views button's tint is emphasis. */}
      <header className="flex items-center gap-2 px-4 h-14 border-b border-border bg-card flex-shrink-0">
        <QuickScopeLogo />
        <div className="w-px h-6 bg-border mx-2" />

        {/*
         * Live opens the dashboard and starts the live TCP session immediately
         * (same idea as Race Studio’s first screen after selecting the logger).
         */}
        <button
          onClick={() => onOpenLive(aimStatus?.connected ? aimStatus.device : null)}
          className="flex items-center gap-2 h-8 px-3.5 rounded-lg text-[13px] font-semibold bg-primary/15 text-primary-text hover:bg-primary/25 transition-colors"
          title={aimStatus?.connected ? 'Open Views: stream live data from the AiM device' : 'Open Views (offline preview: AiM device not reachable)'}
        >
          <Activity className="w-4 h-4" />
          Views
        </button>

        <button
          onClick={() => setAimPickerOpen(true)}
          className={`flex items-center gap-1.5 h-8 px-3 rounded-lg text-[13px] font-medium transition-colors ${
            aimStatus?.connected
              ? 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 hover:bg-emerald-500/20'
              : 'text-foreground/85 hover:bg-muted'
          }`}
          title={aimStatus?.connected ? 'Download sessions from AiM device' : 'Pull sessions from AiM (device not currently reachable via WiFi)'}
        >
          <Download className="w-4 h-4" />
          Pull
        </button>

        <button
          onClick={() => fileInputRef.current?.click()}
          className="flex items-center gap-1.5 h-8 px-3 rounded-lg text-[13px] font-medium text-foreground/85 hover:bg-muted transition-colors"
          title="Upload .xrk / .xrz files"
        >
          <Upload className="w-4 h-4" />
          Upload
        </button>
        <input
          ref={fileInputRef}
          type="file"
          accept=".xrk,.xrz,.XRK,.XRZ"
          multiple
          className="hidden"
          onChange={e => {
            if (e.target.files?.length) enqueueUploads(e.target.files);
            e.target.value = '';
          }}
        />

        <button
          onClick={async () => {
            if (!showActivityLog) {
              try {
                const [uploads, aimPulls] = await Promise.all([
                  fetchUploadLog(),
                  fetchAimPullLog(),
                ]);
                setUploadLog(uploads);
                setAimPullLog(aimPulls);
              } catch {
                setUploadLog([]);
                setAimPullLog([]);
              }
            }
            setShowActivityLog(v => !v);
          }}
          className={`flex items-center gap-1.5 h-8 px-3 rounded-lg text-[13px] font-medium transition-colors ${
            showActivityLog
              ? 'bg-primary/15 text-primary-text'
              : 'text-foreground/85 hover:bg-muted'
          }`}
          title="Recent uploads and AiM pulls (server-side log)"
          aria-pressed={showActivityLog}
        >
          <FileClock className="w-4 h-4" />
          Activity
        </button>

        {syncConfigured && (() => {
          const signedIn = syncStatus?.signed_in === true;
          const uploadable = sessions.filter(s => selected.has(s.id) && s.sync_state === 'local_only').map(s => s.id);
          const title = !signedIn
            ? 'Sign in to the team server (Settings) to upload'
            : uploadable.length === 0
              ? 'Select sessions that are only on this laptop to upload them'
              : `Upload ${uploadable.length} session${uploadable.length === 1 ? '' : 's'} to the team`;
          return (
            <button
              onClick={() => requestUpload(uploadable)}
              disabled={!signedIn || uploadable.length === 0}
              title={title}
              className="flex items-center gap-1.5 h-8 px-3 rounded-lg text-[13px] font-medium text-foreground/85 hover:bg-muted transition-colors disabled:opacity-40 disabled:hover:bg-transparent"
            >
              <CloudUpload className="w-4 h-4" />
              Upload to team
            </button>
          );
        })()}

        <div className="flex-1" />

        {/* Search */}
        <div className="relative">
          <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-muted-foreground" />
          <input
            type="text"
            placeholder="Search sessions..."
            aria-label="Search sessions"
            value={search}
            onChange={e => setSearch(e.target.value)}
            className="pl-8 pr-3 h-8 w-56 rounded-lg text-[13px] bg-muted/60 border border-transparent text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary/50 focus:bg-background transition-colors"
          />
        </div>

        {/* AiM connection, in words rather than a faded icon */}
        {aimStatus?.connected ? (
          <div className="hidden md:flex items-center gap-1.5 text-xs text-emerald-600 dark:text-emerald-400 ml-2" title={aimStatus.device?.device_name || aimStatus.device?.ip}>
            <Wifi className="w-3.5 h-3.5" />
            AiM {aimStatus.device?.device_name ? `(${aimStatus.device.device_name})` : 'Connected'}
          </div>
        ) : (
          <div className="hidden md:flex items-center gap-1.5 text-xs text-muted-foreground ml-2" title="AiM device not reachable over WiFi">
            <WifiOff className="w-3.5 h-3.5" />
            AiM offline
          </div>
        )}

        <div className="w-px h-6 bg-border mx-1" />
        <ThemeToggle theme={theme} onToggle={onToggleTheme} />
        <button
          onClick={onOpenSettings}
          className="p-1.5 rounded-md text-muted-foreground hover:text-foreground hover:bg-muted transition-colors"
          title="Settings"
          aria-label="Settings"
        >
          <Settings className="w-4 h-4" />
        </button>
      </header>

      {/* Error banner */}
      {error && (
        <div className="mx-4 mt-2 px-3 py-2 rounded-md text-xs bg-red-500/10 text-red-500 dark:text-red-400 border border-red-500/20">
          {error}
          <button onClick={() => setError(null)} className="ml-2 underline">dismiss</button>
        </div>
      )}

      {notice && (
        <div className="mx-4 mt-2 px-3 py-2 rounded-md text-xs bg-amber-500/10 text-amber-700 dark:text-amber-400 border border-amber-500/20">
          {notice}
          <button onClick={() => setNotice(null)} className="ml-2 underline">dismiss</button>
        </div>
      )}

      {added > 0 && (
        <div role="status" className="mx-4 mt-2 px-3 py-2 rounded-md text-xs bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 border border-emerald-500/20">
          <span>Added to My sessions{added > 1 ? ` (${added})` : ''}</span>
          <button onClick={() => { setView('mine'); setSearch(''); setAdded(0); }} className="ml-3 font-semibold underline">View</button>
          <button onClick={() => setAdded(0)} className="ml-2 underline">dismiss</button>
        </div>
      )}

      {/* Upload progress banner */}
      {uploadProgress && (
        <div className="mx-4 mt-2 px-3 py-2 rounded-md text-xs bg-primary/10 border border-primary/20">
          <div className="flex items-center justify-between mb-1.5">
            <span className="text-primary-text font-medium flex items-center gap-1.5">
              <Loader2 className="w-3 h-3 animate-spin" />
              {uploadProgress.count > 1
                ? `Uploading ${uploadProgress.fileName} (${uploadProgress.position} of ${uploadProgress.count}) · `
                : 'Uploading '}
              {formatBytes(uploadProgress.loaded)} / {formatBytes(uploadProgress.total)}
            </span>
            <span className="text-muted-foreground tabular">{formatRate(uploadProgress.ratePerSec)}</span>
          </div>
          <div className="h-1 bg-muted/50 rounded-full overflow-hidden">
            <div
              className="h-full bg-primary transition-[width] duration-150"
              style={{ width: `${Math.max(2, (uploadProgress.loaded / Math.max(1, uploadProgress.total)) * 100)}%` }}
            />
          </div>
        </div>
      )}

      {/* Activity log panel */}
      {showActivityLog && (
        <div className="mx-4 mt-2 rounded-md border border-border/50 bg-card/50 overflow-hidden">
          <div className="flex items-center justify-between px-3 py-2 border-b border-border/50">
            <div className="flex items-center gap-2 text-xs font-medium">
              <FileClock className="w-3.5 h-3.5 text-primary-text" />
              Activity (server-side log)
              <div className="flex rounded-md border border-border/50 overflow-hidden ml-2">
                <button
                  onClick={() => setActivityTab('uploads')}
                  className={`px-2 py-0.5 text-[10px] ${activityTab === 'uploads' ? 'bg-primary/20 text-primary-text' : 'text-muted-foreground hover:bg-muted/50'}`}
                >
                  Uploads
                </button>
                <button
                  onClick={() => setActivityTab('aim')}
                  className={`px-2 py-0.5 text-[10px] ${activityTab === 'aim' ? 'bg-primary/20 text-primary-text' : 'text-muted-foreground hover:bg-muted/50'}`}
                >
                  AiM Pulls
                </button>
              </div>
            </div>
            <button
              onClick={async () => {
                try {
                  const [uploads, aimPulls] = await Promise.all([
                    fetchUploadLog(),
                    fetchAimPullLog(),
                  ]);
                  setUploadLog(uploads);
                  setAimPullLog(aimPulls);
                } catch {
                  setUploadLog([]);
                  setAimPullLog([]);
                }
              }}
              className="p-1 rounded text-muted-foreground hover:text-foreground hover:bg-muted/50"
              title="Refresh"
            >
              <RefreshCw className="w-3.5 h-3.5" />
            </button>
          </div>
          <div className="max-h-48 overflow-y-auto">
            {activityTab === 'uploads' ? (
              uploadLog.length === 0 ? (
                <p className="text-xs text-muted-foreground px-3 py-3">No uploads recorded since the backend started.</p>
              ) : (
                <table className="w-full text-xs">
                  <thead className="text-muted-foreground bg-muted/30">
                    <tr>
                      <th className="text-left px-3 py-1.5 font-medium">When</th>
                      <th className="text-left px-3 py-1.5 font-medium">File</th>
                      <th className="text-right px-3 py-1.5 font-medium">Size</th>
                      <th className="text-right px-3 py-1.5 font-medium">Time</th>
                      <th className="text-right px-3 py-1.5 font-medium">Rate</th>
                      <th className="text-left px-3 py-1.5 font-medium">From</th>
                      <th className="text-left px-3 py-1.5 font-medium">Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {uploadLog.map((e, i) => (
                      <tr key={i} className="border-t border-border/30 hover:bg-muted/20">
                        <td className="px-3 py-1.5 text-muted-foreground tabular">{formatRelativeTime(e.ts)}</td>
                        <td className="px-3 py-1.5 font-mono truncate max-w-[200px]" title={e.filename}>{e.filename}</td>
                        <td className="px-3 py-1.5 text-right tabular">{formatBytes(e.size)}</td>
                        <td className="px-3 py-1.5 text-right tabular">{e.duration_s.toFixed(2)}s</td>
                        <td className="px-3 py-1.5 text-right tabular">
                          {e.duration_s > 0 ? formatRate(e.size / e.duration_s) : '—'}
                        </td>
                        <td className="px-3 py-1.5 font-mono text-muted-foreground">{e.client_ip}</td>
                        <td className="px-3 py-1.5">
                          <span className={
                            e.status === 'ok'
                              ? 'text-emerald-500 dark:text-emerald-400'
                              : 'text-red-500 dark:text-red-400'
                          } title={e.error}>
                            {e.status}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )
            ) : aimPullLog.length === 0 ? (
              <p className="text-xs text-muted-foreground px-3 py-3">No AiM list/pull attempts recorded since the backend started.</p>
            ) : (
              <table className="w-full text-xs">
                <thead className="text-muted-foreground bg-muted/30">
                  <tr>
                    <th className="text-left px-3 py-1.5 font-medium">When</th>
                    <th className="text-left px-3 py-1.5 font-medium">Action</th>
                    <th className="text-left px-3 py-1.5 font-medium">File</th>
                    <th className="text-right px-3 py-1.5 font-medium">Size</th>
                    <th className="text-right px-3 py-1.5 font-medium">Time</th>
                    <th className="text-left px-3 py-1.5 font-medium">Device</th>
                    <th className="text-left px-3 py-1.5 font-medium">Status</th>
                  </tr>
                </thead>
                <tbody>
                  {aimPullLog.map((e, i) => (
                    <tr key={i} className="border-t border-border/30 hover:bg-muted/20">
                      <td className="px-3 py-1.5 text-muted-foreground tabular">{formatRelativeTime(e.ts)}</td>
                      <td className="px-3 py-1.5">{e.action}</td>
                      <td className="px-3 py-1.5 font-mono truncate max-w-[160px]" title={e.filename}>
                        {e.filename || (e.session_count != null ? `${e.session_count} sessions` : '—')}
                      </td>
                      <td className="px-3 py-1.5 text-right tabular">{e.size > 0 ? formatBytes(e.size) : '—'}</td>
                      <td className="px-3 py-1.5 text-right tabular">{e.duration_s > 0 ? `${e.duration_s.toFixed(2)}s` : '—'}</td>
                      <td className="px-3 py-1.5 font-mono text-muted-foreground">{e.device_ip || '—'}</td>
                      <td className="px-3 py-1.5">
                        <span className={
                          e.status === 'ok' || e.status === 'list_ok'
                            ? 'text-emerald-500 dark:text-emerald-400'
                            : 'text-red-500 dark:text-red-400'
                        } title={e.error}>
                          {e.status}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </div>
      )}

      {syncConfigured && (
        <div role="tablist" className="flex gap-1 px-4 pt-2 border-b border-border flex-shrink-0">
          {([['mine', 'My sessions'], ['team', 'Team database'], ...(isAdmin ? [['log', 'Team log'] as const] : [])] as const).map(([key, text]) => (
            <button
              key={key}
              role="tab"
              aria-selected={view === key}
              onClick={() => setView(key)}
              className={`px-3 py-1.5 -mb-px text-[13px] font-medium border-b-2 transition-colors ${
                view === key ? 'border-primary text-foreground' : 'border-transparent text-muted-foreground hover:text-foreground'
              }`}
            >
              {text}
            </button>
          ))}
        </div>
      )}

      {syncConfigured && view === 'log' && isAdmin ? (
        <TeamLog />
      ) : syncConfigured && view === 'team' ? (
        <TeamDatabase
          sessions={sessions}
          user={syncStatus?.signed_in ? syncStatus.user : null}
          refreshing={refreshing}
          lastSync={syncStatus?.last_sync ?? null}
          adding={adding}
          onAdd={addHere}
          onOpen={id => { const s = sessions.find(x => x.id === id); if (s) handleSessionClick(s); }}
          onEdit={setEditing}
          onRefresh={refreshTeam}
          onDeleteForTeam={s => handleDeleteForTeam(undefined, s)}
        />
      ) : (
      /* Session list */
      <div id="session-list-scroll" className="flex-1 overflow-y-auto px-4 py-3">
        {sessionsLoading ? (
          <div className="flex flex-col items-center justify-center h-full gap-3 text-muted-foreground">
            <Loader2 className="w-8 h-8 text-primary-text animate-spin" aria-hidden />
            <p className="text-sm font-medium text-foreground/60">Loading sessions...</p>
          </div>
        ) : sortedSessions.length === 0 ? (
          <div className="flex flex-col items-center justify-center h-full gap-3 text-muted-foreground">
            {localSessions.length === 0 ? (
              <>
                <div className="w-16 h-16 rounded-full bg-muted/20 border border-border/50 flex items-center justify-center">
                  <Upload className="w-7 h-7" />
                </div>
                <p className="text-sm font-medium text-foreground/60">No sessions yet</p>
                <p className="text-xs text-center max-w-xs">
                  Upload <span className="font-mono text-primary-text/80">.xrk</span> files or pull from an AiM device to get started.
                </p>
              </>
            ) : (
              <p className="text-sm">No sessions match your search</p>
            )}
          </div>
        ) : (
          <div className="space-y-5 max-w-5xl mx-auto">
            {sessionGroups.map(group => (
            <section key={group.label} aria-label={group.label}>
              <h2 className="px-1 mb-1.5 text-xs font-semibold text-muted-foreground">{group.label}</h2>
              <div className="rounded-xl border border-[hsl(225,25%,85%)] dark:border-border/60 bg-[hsl(225,30%,97%)] dark:bg-card divide-y divide-[hsl(225,25%,88%)] dark:divide-border/50">
            {group.items.map(session => {
              const isLoading = loadingId === session.id;
              // Any load in flight blocks the other rows too (see loadBusyRef).
              const isBlocked = loadingId !== null;
              const sourceCfg = SOURCE_CONFIG[session.source];
              const SourceIcon = sourceCfg.icon;

              return (
                // A div, not a <button>: the row contains its own <input> and action buttons,
                // and interactive content nested in a button is invalid HTML.
                <div
                  key={session.id}
                  role="button"
                  tabIndex={isLoading ? -1 : 0}
                  aria-disabled={isBlocked}
                  onClick={() => { if (!isBlocked) handleSessionClick(session); }}
                  onKeyDown={(e) => {
                    if (e.target !== e.currentTarget || isBlocked) return;
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      handleSessionClick(session);
                    }
                  }}
                  className={`w-full flex items-center gap-3 px-3.5 py-2.5 first:rounded-t-xl last:rounded-b-xl text-left hover:bg-[hsl(225,35%,93%)] dark:hover:bg-muted/70 focus-visible:bg-muted/70 transition-colors group ${isLoading ? 'opacity-60' : 'cursor-pointer'}`}
                >
                  {syncConfigured && (
                    <input
                      type="checkbox"
                      aria-label={`Select ${session.aim_session_id || session.filename}`}
                      checked={selected.has(session.id)}
                      onClick={(e) => e.stopPropagation()}
                      onChange={() => toggleSelected(session.id)}
                      className="flex-shrink-0"
                    />
                  )}

                  {/* GPS thumbnail (only for sessions with a local file) */}
                  {session.local_path ? (
                    <GPSThumbnail sessionId={session.id} size={36} />
                  ) : (
                    <div aria-hidden className="w-9 h-9 rounded-md bg-muted/50 flex-shrink-0" />
                  )}

                  {/* Main info */}
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      {renamingId === session.id ? (
                        <input
                          ref={renameInputRef}
                          value={renameValue}
                          onChange={e => setRenameValue(e.target.value)}
                          onBlur={submitRename}
                          onKeyDown={e => {
                            if (e.key === 'Enter') submitRename();
                            if (e.key === 'Escape') {
                              renameDoneRef.current = true;
                              setRenamingId(null);
                            }
                          }}
                          onClick={e => e.stopPropagation()}
                          className="text-sm font-medium text-foreground bg-muted/50 border border-primary/50 rounded px-1.5 py-0.5 outline-none w-full max-w-[260px]"
                          autoFocus
                        />
                      ) : (
                        <span className="text-sm font-medium text-foreground truncate">
                          {session.aim_session_id || session.filename}
                        </span>
                      )}
                      {syncConfigured && session.sync_state && SYNC_BADGES[session.sync_state] && (
                        <span className={`px-1.5 py-0.5 rounded text-[10px] font-medium ${SYNC_BADGES[session.sync_state].cls}`}>
                          {SYNC_BADGES[session.sync_state].label}
                        </span>
                      )}
                    </div>
                    {/* One quiet details line; each item its own node, dot-separated */}
                    <div className="flex items-center mt-0.5 text-xs text-muted-foreground min-w-0 overflow-hidden whitespace-nowrap">
                      {[session.vehicle_name, session.track_name, session.driver_name, session.recorded_at && formatDate(session.recorded_at)]
                        .filter(Boolean)
                        .map((item, i) => (
                          <span key={i} className="flex items-center min-w-0">
                            {i > 0 && <span aria-hidden className="mx-1.5 text-muted-foreground/60">·</span>}
                            <span className="truncate">{item}</span>
                          </span>
                        ))}
                    </div>
                  </div>

                  {/* Meta pills */}
                  <div className="hidden sm:flex items-center gap-4 flex-shrink-0 text-[13px] text-muted-foreground">
                    {session.index_status === 'pending' ? (
                      <span
                        className="inline-flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded bg-primary/10 text-primary-text"
                        title="Downloaded; reading laps and metadata in the background"
                      >
                        <Loader2 className="w-2.5 h-2.5 animate-spin" />
                        Indexing
                      </span>
                    ) : null}
                    {/* Fixed-width, right-aligned columns so numbers line up row to row */}
                    <span className="w-14 text-right tabular">{session.lap_count > 0 ? `${session.lap_count} laps` : ''}</span>
                    {session.index_status !== 'pending' && (
                      <span className="w-16 text-right tabular text-foreground">{formatDuration(session.duration_s)}</span>
                    )}
                    <span title={sourceCfg.label} aria-label={sourceCfg.label} className="inline-flex w-4 justify-center">
                      <SourceIcon className="w-3.5 h-3.5" />
                    </span>
                  </div>

                  {/* Actions */}
                  <div className="flex items-center gap-1 flex-shrink-0">
                    {isLoading ? (
                      <Loader2 className="w-4 h-4 text-primary-text animate-spin" />
                    ) : (
                      <>
                        <div
                          className="relative"
                          ref={exportMenuSessionId === session.id ? exportMenuRef : undefined}
                        >
                          <button
                            type="button"
                            onClick={(e) => openExportMenu(e, session.id)}
                            disabled={exportBusyId === session.id}
                            className="p-1 rounded opacity-0 group-hover:opacity-100 text-muted-foreground hover:text-primary transition-all disabled:opacity-50"
                            title="Export"
                          >
                            {exportBusyId === session.id ? (
                              <Loader2 className="w-3.5 h-3.5 animate-spin" />
                            ) : (
                              <Download className="w-3.5 h-3.5" />
                            )}
                          </button>
                          {exportMenuSessionId === session.id && (
                            <div
                              className={`absolute right-0 ${isExportMenuAbove ? 'bottom-full mb-1' : 'top-full mt-1'} z-30 min-w-[168px] rounded-md border border-border bg-card py-1 shadow-lg`}
                              data-testid="session-export-menu"
                              data-placement={isExportMenuAbove ? 'above' : 'below'}
                              onClick={e => e.stopPropagation()}
                            >
                              <button
                                type="button"
                                className="w-full px-3 py-1.5 text-left text-xs text-foreground hover:bg-muted/50"
                                onClick={(e) => handleExportCsv(e, session)}
                              >
                                Export CSV…
                              </button>
                              <button
                                type="button"
                                className="w-full px-3 py-1.5 text-left text-xs text-foreground hover:bg-muted/50"
                                onClick={(e) => handleExportXrk(e, session)}
                              >
                                Export XRK…
                              </button>
                            </div>
                          )}
                        </div>
                        <button
                          onClick={(e) => startRename(e, session)}
                          className="p-1 rounded opacity-0 group-hover:opacity-100 text-muted-foreground hover:text-primary-text transition-all"
                          title="Rename"
                        >
                          <Pencil className="w-3.5 h-3.5" />
                        </button>
                        {syncConfigured && syncStatus?.signed_in && session.sync_state === 'local_only' && (
                          <button
                            onClick={(e) => { e.stopPropagation(); requestUpload([session.id]); }}
                            className="p-1 rounded opacity-0 group-hover:opacity-100 text-muted-foreground hover:text-primary-text transition-all"
                            title="Upload to team"
                          >
                            <CloudUpload className="w-3.5 h-3.5" />
                          </button>
                        )}
                        {syncConfigured && syncStatus?.user?.role === 'admin' && isOnServer(session) && (
                          <button
                            onClick={(e) => handleDeleteForTeam(e, session)}
                            className="p-1 rounded opacity-0 group-hover:opacity-100 text-muted-foreground hover:text-red-500 dark:hover:text-red-400 transition-all"
                            title="Delete for team"
                          >
                            <CloudOff className="w-3.5 h-3.5" />
                          </button>
                        )}
                        {/* Local only: on this laptop. For a session the team has, this removes just the file. */}
                        {!(isOnServer(session) && !session.local_path) && (
                          <button
                            onClick={(e) => handleDelete(e, session)}
                            className="p-1 rounded opacity-0 group-hover:opacity-100 text-muted-foreground hover:text-red-500 dark:hover:text-red-400 transition-all"
                            title={isOnServer(session) ? 'Remove from this laptop' : 'Delete'}
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        )}
                        <ChevronRight className="w-4 h-4 text-muted-foreground/30 group-hover:text-muted-foreground transition-colors" />
                      </>
                    )}
                  </div>
                </div>
              );
            })}
              </div>
            </section>
            ))}
          </div>
        )}
      </div>
      )}

      {uploadIds && (
        <UploadDetailsDialog
          mode="upload"
          count={uploadIds.length}
          initial={uploadIds.length === 1 ? (sessions.find(s => s.id === uploadIds[0]) ?? {}) as Partial<SessionDetails> : {}}
          suggestions={suggestions}
          onSubmit={submitUpload}
          onClose={() => setUploadIds(null)}
        />
      )}
      {editing && (
        <UploadDetailsDialog
          mode="edit"
          count={1}
          initial={editing as Partial<SessionDetails>}
          suggestions={suggestions}
          onSubmit={submitEdit}
          onClose={() => setEditing(null)}
        />
      )}

      {/* Drag overlay */}
      {isDragOver && (
        <div className="absolute inset-0 bg-primary/10 border-2 border-dashed border-primary/50 flex items-center justify-center z-10 rounded-lg">
          <div className="bg-card/90 rounded-xl px-6 py-4 text-center">
            <Upload className="w-6 h-6 text-primary-text mx-auto mb-2" />
            <p className="text-sm font-medium text-foreground">Drop .xrk / .xrz files to upload</p>
          </div>
        </div>
      )}

      {/* AiM Session Picker */}
      <Presence show={aimPickerOpen}>
        {aimPickerOpen && (
        <AimSessionPicker
          onClose={() => setAimPickerOpen(false)}
          onDownloaded={handleAimPickerDownloaded}
        />
        )}
      </Presence>

      {csvExport && (
        <ExportDialog
          key={csvExport.sessionId}
          sessionId={csvExport.sessionId}
          browserChannels={csvExport.channels}
          fileName={csvExport.fileName}
          exportBaseName={csvExport.exportBaseName}
          onClose={() => setCsvExport(null)}
        />
      )}

      {/* Footer */}
      <div className="px-4 py-2 border-t border-border/50 bg-card/30 text-xs text-muted-foreground">
        {sessionsLoading
          ? 'Loading sessions…'
          : `${localSessions.length} session${localSessions.length !== 1 ? 's' : ''}`}
      </div>
    </div>
  );
}


