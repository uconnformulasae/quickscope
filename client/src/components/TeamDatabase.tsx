import { useMemo, useState } from 'react';
import { ArrowDown, ArrowUp, Download, FolderOpen, Loader2, Pencil, RefreshCw, Trash2 } from 'lucide-react';
import { EVENT_TYPES, WEATHER, type LocalSession, type TeamUser } from '../lib/api';
import { withOwnValues } from '../lib/detailValue';
import { matchesSearch, searchWords } from '../lib/teamSearch';
import { TeamSearchBox } from './TeamSearchBox';

interface TeamDatabaseProps {
  /** Every row the laptop knows; only those on the team server are shown. */
  sessions: LocalSession[];
  user: TeamUser | null;
  refreshing: boolean;
  lastSync: string | null;
  /** Ids being downloaded right now. */
  adding?: Set<string>;
  onAdd: (ids: string[]) => void;
  onOpen: (id: string) => void;
  onEdit: (session: LocalSession) => void;
  onRefresh: () => void;
  /** Admins only: remove a session from the team library (nobody's file is deleted). */
  onDeleteForTeam?: (session: LocalSession) => void;
}

type SortKey = 'file' | 'date' | 'event' | 'track' | 'driver' | 'car' | 'weather' | 'uploader';

const SORT_VALUE: Record<SortKey, (s: LocalSession) => string> = {
  file: s => s.filename,
  date: s => s.recorded_at || s.created_at || '',
  event: s => s.event_type || '',
  track: s => s.track_name || '',
  driver: s => s.driver_name || '',
  car: s => s.vehicle_name || '',
  weather: s => s.weather || '',
  uploader: s => s.uploaded_by || '',
};

export const missingInfo = (s: LocalSession) => !s.event_type || !s.track_name?.trim() || !s.driver_name?.trim();

/** On this computer: the same rule My sessions lists by. */
const haveIt = (s: LocalSession) => s.sync_state !== 'on_server';

export const mayEditTeamDetails = (s: LocalSession, user: TeamUser | null) =>
  user !== null && (user.role === 'admin' || (!!s.uploaded_by && s.uploaded_by === user.login));

const selectCls =
  'h-8 px-2 rounded-lg text-[13px] bg-muted/60 border border-transparent text-foreground focus:outline-none focus:border-primary/50';

function shortDate(iso: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '—' : d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

/** Every session on the team server: search, filter, and choose which to keep on this computer. */
export function TeamDatabase({
  sessions, user, refreshing, lastSync, adding, onAdd, onOpen, onEdit, onRefresh, onDeleteForTeam,
}: TeamDatabaseProps) {
  const [search, setSearch] = useState('');
  const [eventType, setEventType] = useState('');
  const [weather, setWeather] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [sort, setSort] = useState<{ key: SortKey; asc: boolean }>({ key: 'date', asc: false });
  const [showMine, setShowMine] = useState(false);
  const [onlyMissing, setOnlyMissing] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());

  const team = useMemo(() => sessions.filter(s => s.remote_rev != null), [sessions]);

  const eventTypes = withOwnValues(EVENT_TYPES, team.map(s => s.event_type));
  const weathers = withOwnValues(WEATHER, team.map(s => s.weather));
  const mineCount = useMemo(() => team.filter(haveIt).length, [team]);
  const offered = useMemo(() => (showMine ? team : team.filter(s => !haveIt(s))), [team, showMine]);

  const rows = useMemo(() => {
    const words = searchWords(search);
    const filtered = offered.filter(s => {
      if (eventType && s.event_type !== eventType) return false;
      if (weather && s.weather !== weather) return false;
      if (onlyMissing && !missingInfo(s)) return false;
      const day = (s.recorded_at || '').slice(0, 10);
      if (from && (!day || day < from)) return false;
      if (to && (!day || day > to)) return false;
      return matchesSearch(s, words);
    });
    const value = SORT_VALUE[sort.key];
    return filtered.sort((a, b) => {
      const cmp = value(a).localeCompare(value(b), undefined, { sensitivity: 'base', numeric: true });
      return sort.asc ? cmp : -cmp;
    });
  }, [offered, search, eventType, weather, onlyMissing, from, to, sort]);

  const filtering = !!(search || eventType || weather || from || to || onlyMissing);
  const clearFilters = () => {
    setSearch('');
    setEventType('');
    setWeather('');
    setFrom('');
    setTo('');
    setOnlyMissing(false);
  };

  // Only rows that can be seen are added, whatever was ticked before the filters changed.
  const addable = rows.filter(s => !haveIt(s) && !adding?.has(s.id)).map(s => s.id);
  const picked = addable.filter(id => selected.has(id));
  const toggle = (id: string) => setSelected(prev => {
    const next = new Set(prev);
    if (!next.delete(id)) next.add(id);
    return next;
  });

  const header = (key: SortKey, text: string) => (
    <th className="text-left font-medium px-3 py-2">
      <button
        onClick={() => setSort(s => ({ key, asc: s.key === key ? !s.asc : key !== 'date' }))}
        className="inline-flex items-center gap-1 hover:text-foreground"
      >
        {text}
        {sort.key === key && (sort.asc ? <ArrowUp className="w-3 h-3" /> : <ArrowDown className="w-3 h-3" />)}
      </button>
    </th>
  );

  if (user === null) {
    return (
      <div className="flex-1 flex items-center justify-center text-sm text-muted-foreground">
        Sign in to the team server in Settings to see the team database.
      </div>
    );
  }

  return (
    <div className="flex-1 flex flex-col min-h-0">
      <div className="flex flex-wrap items-center gap-2 px-6 py-3 border-b border-border">
        <TeamSearchBox value={search} onChange={setSearch} sessions={offered} />
        <select aria-label="Event type filter" className={selectCls} value={eventType} onChange={e => setEventType(e.target.value)}>
          <option value="">All events</option>
          {eventTypes.map(t => <option key={t} value={t}>{t}</option>)}
        </select>
        <select aria-label="Weather filter" className={selectCls} value={weather} onChange={e => setWeather(e.target.value)}>
          <option value="">Any weather</option>
          {weathers.map(w => <option key={w} value={w}>{w}</option>)}
        </select>
        <input type="date" aria-label="From date" className={selectCls} value={from} onChange={e => setFrom(e.target.value)} />
        <span className="text-xs text-muted-foreground">to</span>
        <input type="date" aria-label="To date" className={selectCls} value={to} onChange={e => setTo(e.target.value)} />
        <label className="flex items-center gap-1.5 text-xs text-foreground/85">
          <input type="checkbox" checked={onlyMissing} onChange={e => setOnlyMissing(e.target.checked)} />
          Missing info
        </label>
        {filtering && (
          <button onClick={clearFilters} className="h-8 px-2.5 rounded-lg text-xs font-medium text-primary-text hover:bg-muted">
            Clear filters
          </button>
        )}
        <div className="flex-1" />
        <label className="flex items-center gap-1.5 text-xs text-foreground/85">
          <input type="checkbox" checked={showMine} onChange={e => setShowMine(e.target.checked)} />
          Show logs I already have ({mineCount})
        </label>
        {picked.length > 0 && (
          <button
            onClick={() => { onAdd(picked); setSelected(new Set()); }}
            className="flex items-center gap-1.5 h-8 px-3 rounded-lg text-[13px] font-semibold bg-primary/15 text-primary-text hover:bg-primary/25"
          >
            <Download className="w-4 h-4" />
            Add selected ({picked.length})
          </button>
        )}
        <span className="text-xs text-muted-foreground">
          {rows.length} of {offered.length}
          {lastSync && ` · checked ${new Date(lastSync).toLocaleTimeString()}`}
        </span>
        <button
          onClick={onRefresh}
          disabled={refreshing}
          className="flex items-center gap-1.5 h-8 px-3 rounded-lg text-[13px] font-medium text-foreground/85 hover:bg-muted disabled:opacity-50"
        >
          <RefreshCw className={`w-4 h-4 ${refreshing ? 'animate-spin' : ''}`} />
          Refresh
        </button>
      </div>

      <div className="flex-1 overflow-auto">
        {rows.length === 0 ? (
          <div className="text-sm text-muted-foreground text-center py-12 space-y-2">
            <p>
              {team.length === 0 ? 'Nothing has been uploaded to the team yet.'
                : offered.length === 0 ? 'You already have every log in the team database.'
                : 'No team sessions match these filters.'}
            </p>
            {filtering && offered.length > 0 && (
              <button onClick={clearFilters} className="text-xs font-medium text-primary-text underline">Clear filters</button>
            )}
          </div>
        ) : (
          <table className="w-full text-[13px]">
            <thead className="sticky top-0 bg-background text-xs text-muted-foreground border-b border-border">
              <tr>
                <th className="w-8 px-3 py-2" />
                {header('file', 'File name')}
                {header('date', 'Date')}
                {header('event', 'Event')}
                {header('track', 'Track')}
                {header('driver', 'Driver')}
                {header('car', 'Car')}
                {header('weather', 'Weather')}
                {header('uploader', 'Uploaded by')}
                <th className="px-3 py-2" />
              </tr>
            </thead>
            <tbody>
              {rows.map(s => {
                const here = haveIt(s) && !!s.local_path;
                const busy = adding?.has(s.id) ?? false;
                return (
                  <tr key={s.id} data-file={s.filename} className="border-b border-border/60 hover:bg-muted/40">
                    <td className="px-3 py-2">
                      {!haveIt(s) && (
                        <input type="checkbox" aria-label={`Select ${s.filename}`} checked={selected.has(s.id)} onChange={() => toggle(s.id)} />
                      )}
                    </td>
                    <td className="px-3 py-2 font-medium max-w-[260px] truncate" title={s.filename}>{s.filename}</td>
                    <td className="px-3 py-2 whitespace-nowrap">{shortDate(s.recorded_at)}</td>
                    <td className="px-3 py-2">
                      {s.event_type || <span className="text-muted-foreground">—</span>}
                      {missingInfo(s) && (
                        <span className="ml-2 px-1.5 py-0.5 rounded text-[10px] font-medium bg-amber-500/15 text-amber-600 dark:text-amber-400">
                          Missing info
                        </span>
                      )}
                    </td>
                    <td className="px-3 py-2">{s.track_name || '—'}</td>
                    <td className="px-3 py-2">{s.driver_name || '—'}</td>
                    <td className="px-3 py-2">{s.vehicle_name || '—'}</td>
                    <td className="px-3 py-2">{s.weather || '—'}</td>
                    <td className="px-3 py-2 text-muted-foreground">{s.uploaded_by || '—'}</td>
                    <td className="px-3 py-2">
                      <div className="flex items-center justify-end gap-1.5 whitespace-nowrap">
                        {mayEditTeamDetails(s, user) && (
                          <button
                            onClick={() => onEdit(s)}
                            aria-label={`Edit details of ${s.filename}`}
                            title="Edit details"
                            className="p-1.5 rounded text-muted-foreground hover:text-foreground hover:bg-muted"
                          >
                            <Pencil className="w-3.5 h-3.5" />
                          </button>
                        )}
                        {user.role === 'admin' && onDeleteForTeam && (
                          <button
                            onClick={() => onDeleteForTeam(s)}
                            aria-label={`Delete ${s.filename} for the team`}
                            title="Delete for team"
                            className="p-1.5 rounded text-muted-foreground hover:text-red-500 hover:bg-muted"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        )}
                        {here ? (
                          <>
                            <span className="text-xs text-emerald-600 dark:text-emerald-400">On this computer</span>
                            <button
                              onClick={() => onOpen(s.id)}
                              className="flex items-center gap-1 h-7 px-2.5 rounded-md text-xs font-medium hover:bg-muted"
                            >
                              <FolderOpen className="w-3.5 h-3.5" /> Open
                            </button>
                          </>
                        ) : (
                          <button
                            onClick={() => onAdd([s.id])}
                            disabled={busy}
                            className="flex items-center gap-1 h-7 px-2.5 rounded-md text-xs font-medium bg-primary/10 text-primary-text hover:bg-primary/20 disabled:opacity-50"
                          >
                            {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Download className="w-3.5 h-3.5" />}
                            Add to this computer
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
