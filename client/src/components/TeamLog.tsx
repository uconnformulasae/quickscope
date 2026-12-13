import { useCallback, useEffect, useState } from 'react';
import { RefreshCw, Search } from 'lucide-react';
import { getTeamLog, type TeamLogAction, type TeamLogEntry } from '../lib/api';
import { sanitizeSearch, searchWords } from '../lib/teamSearch';

const ACTIONS: Record<TeamLogAction, string> = {
  uploaded: 'Uploaded', edited: 'Edited', deleted: 'Deleted', restored: 'Restored', downloaded: 'Downloaded',
};

/** The names the upload form uses. */
const FIELDS: Record<string, string> = {
  filename: 'File name', track_name: 'Track', driver_name: 'Driver', vehicle_name: 'Car', recorded_at: 'Date',
  duration_s: 'Duration', lap_count: 'Laps', notes: 'Notes', event_type: 'Event type', weather: 'Weather',
};

const show = (value: unknown) => `"${value ?? ''}"`;
const changeLines = (e: TeamLogEntry) =>
  Object.entries(e.changes ?? {}).map(([field, [from, to]]) => `${FIELDS[field] ?? field}: ${show(from)} → ${show(to)}`);

const controlCls =
  'h-8 px-2 rounded-lg text-[13px] bg-muted/60 border border-transparent text-foreground focus:outline-none focus:border-primary/50';

/** Who did what to the team library (admins only). */
export function TeamLog() {
  const [entries, setEntries] = useState<TeamLogEntry[]>([]);
  const [more, setMore] = useState(false);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [action, setAction] = useState('');

  /** Without ``before``: the newest page, replacing what is shown. */
  const load = useCallback(async (before?: number) => {
    setBusy(true);
    setError(null);
    try {
      const page = await getTeamLog(before);
      setEntries(prev => (before === undefined ? page.entries : [...prev, ...page.entries]));
      setMore(page.more);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load the team log');
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  const words = searchWords(search);
  const rows = entries.filter(e => {
    if (action && e.action !== action) return false;
    const text = [e.user, e.filename, ...changeLines(e)].join('\n').toLowerCase();
    return words.every(w => text.includes(w));
  });

  return (
    <div className="flex-1 flex flex-col min-h-0">
      <div className="flex flex-wrap items-center gap-2 px-6 py-3 border-b border-border">
        <div className="relative">
          <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-muted-foreground" />
          <input
            aria-label="Search the team log"
            placeholder="Who, file, change…"
            value={search}
            onChange={e => setSearch(sanitizeSearch(e.target.value))}
            className={`${controlCls} pl-8 w-60`}
          />
        </div>
        <select aria-label="Action filter" className={controlCls} value={action} onChange={e => setAction(e.target.value)}>
          <option value="">All actions</option>
          {Object.entries(ACTIONS).map(([value, text]) => <option key={value} value={value}>{text}</option>)}
        </select>
        <div className="flex-1" />
        <span className="text-xs text-muted-foreground">{rows.length} of {entries.length} loaded</span>
        <button
          onClick={() => load()}
          disabled={busy}
          className="flex items-center gap-1.5 h-8 px-3 rounded-lg text-[13px] font-medium text-foreground/85 hover:bg-muted disabled:opacity-50"
        >
          <RefreshCw className={`w-4 h-4 ${busy ? 'animate-spin' : ''}`} />
          Refresh
        </button>
      </div>

      <div className="flex-1 overflow-auto">
        {error && (
          <div role="alert" className="mx-6 mt-3 px-3 py-2 rounded-md text-xs bg-red-500/10 text-red-500 dark:text-red-400 border border-red-500/20">
            {error}
          </div>
        )}
        {rows.length > 0 ? (
          <table className="w-full text-[13px]">
            <thead className="sticky top-0 bg-background text-xs text-muted-foreground border-b border-border">
              <tr>
                {['When', 'Who', 'Action', 'File', 'Changes'].map(t => <th key={t} className="text-left font-medium px-3 py-2">{t}</th>)}
              </tr>
            </thead>
            <tbody>
              {rows.map(e => (
                <tr key={e.id} data-file={e.filename} className="border-b border-border/60 align-top">
                  <td className="px-3 py-2 whitespace-nowrap">{new Date(e.at).toLocaleString()}</td>
                  <td className="px-3 py-2">{e.user}</td>
                  <td className="px-3 py-2">{ACTIONS[e.action] ?? e.action}</td>
                  <td className="px-3 py-2 break-all">{e.filename || '—'}</td>
                  <td className="px-3 py-2 text-muted-foreground break-words">
                    {changeLines(e).map(line => <div key={line}>{line}</div>)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : !busy && !error && (
          <p className="text-sm text-muted-foreground text-center py-12">
            {entries.length === 0 ? 'No activity yet.' : 'No loaded entries match these filters.'}
          </p>
        )}
        {more && (
          <div className="text-center py-3">
            <button
              onClick={() => load(entries[entries.length - 1]?.id)}
              disabled={busy}
              className="px-3.5 py-1.5 rounded-md text-xs font-medium border border-border hover:bg-muted disabled:opacity-50"
            >
              Load more
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
