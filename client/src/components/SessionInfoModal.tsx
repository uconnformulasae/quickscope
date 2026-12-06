import { useState, useRef, useEffect, useCallback } from 'react';
import { X } from 'lucide-react';
import { listSessions, patchSessionMetadata, renameSession } from '../lib/api';
import type { LocalSession } from '../lib/api';
import { Modal } from './Modal';

const SOURCE_LABELS: Record<LocalSession['source'], string> = {
  manual_upload: 'Manual upload',
  aim_device: 'AiM device',
};

interface SessionInfoModalProps {
  sessionId: string;
  metadata: {
    driver: string;
    vehicle: string;
    venue: string;
    date: string;
    time: string;
    championship: string;
    sessionType: string;
  };
  durationMs: number;
  lapCount: number;
  fileName: string;
  source: LocalSession['source'];
  onClose: () => void;
  onFileRenamed?: (newFileName: string) => void;
}

/** What the editor holds while the user types. */
interface Draft {
  filename: string;
  driver: string;
  vehicle: string;
  track: string;
  notes: string;
}

function toDraft(fileName: string, s: LocalSession | null, fallback: SessionInfoModalProps['metadata']): Draft {
  return {
    filename: fileName,
    driver: s ? s.driver_name : fallback.driver,
    vehicle: s ? s.vehicle_name : fallback.vehicle,
    track: s ? s.track_name : fallback.venue,
    notes: s?.notes ?? '',
  };
}

function formatDuration(ms: number): string {
  const totalSec = ms / 1000;
  const min = Math.floor(totalSec / 60);
  const sec = (totalSec % 60).toFixed(2);
  return `${min}:${sec.padStart(5, '0')}`;
}

export function SessionInfoModal({
  sessionId,
  metadata,
  durationMs,
  lapCount,
  fileName,
  source,
  onClose,
  onFileRenamed,
}: SessionInfoModalProps) {
  const [saved, setSaved] = useState<LocalSession | null>(null);
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft>(() => toDraft(fileName, null, metadata));

  // The saved values (driver, track, vehicle, notes) live in the library, not in the open session.
  useEffect(() => {
    let alive = true;
    listSessions()
      .then((all) => {
        const found = Array.isArray(all) ? all.find((s) => s.id === sessionId) : undefined;
        if (alive && found) setSaved(found);
      })
      .catch(() => { /* keep showing the open session's values; editing stays off */ });
    return () => { alive = false; };
  }, [sessionId]);

  useEffect(() => {
    if (!editing) setDraft(toDraft(fileName, saved, metadata));
  }, [fileName, saved, metadata, editing]);

  const patchDraft = (changes: Partial<Draft>) => setDraft((d) => ({ ...d, ...changes }));

  const handleCancel = () => {
    setDraft(toDraft(fileName, saved, metadata));
    setError(null);
    setEditing(false);
  };

  const handleSave = useCallback(async () => {
    if (!saved) return;
    const changes: Parameters<typeof patchSessionMetadata>[1] = {};
    if (draft.driver !== saved.driver_name) changes.driver_name = draft.driver;
    if (draft.vehicle !== saved.vehicle_name) changes.vehicle_name = draft.vehicle;
    if (draft.track !== saved.track_name) changes.track_name = draft.track;
    if (draft.notes !== (saved.notes ?? '')) changes.notes = draft.notes;
    const renamed = draft.filename !== fileName;

    if (!renamed && Object.keys(changes).length === 0) {
      setEditing(false);
      return;
    }

    setSaving(true);
    setError(null);
    let current = saved;
    try {
      if (renamed) {
        current = { ...current, ...(await renameSession(sessionId, draft.filename)) };
        setSaved(current);
        onFileRenamed?.(current.filename);
      }
      if (Object.keys(changes).length > 0) {
        current = { ...current, ...(await patchSessionMetadata(sessionId, changes)) };
        setSaved(current);
      }
      setEditing(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save');
    } finally {
      setSaving(false);
    }
  }, [draft, saved, fileName, sessionId, onFileRenamed]);

  const view = editing ? draft : toDraft(fileName, saved, metadata);

  return (
    <Modal onClose={onClose} className="w-[520px] max-h-[88vh] overflow-y-auto">
      {/* Header */}
      <div className="flex items-center justify-between px-6 pt-5 pb-4 border-b border-border">
        <span className="text-[15px] font-semibold text-foreground">Session Info</span>
        <div className="flex items-center gap-2">
          {!editing && (
            <button
              onClick={() => { setError(null); setEditing(true); }}
              disabled={!saved}
              className="px-3.5 py-1 rounded-md bg-primary/10 text-primary-text text-xs font-medium hover:bg-primary/20 transition-colors disabled:opacity-40"
            >
              Edit
            </button>
          )}
          <button
            onClick={onClose}
            aria-label="Close"
            className="p-1 rounded text-muted-foreground hover:text-foreground transition-colors"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* Body */}
      <div className="px-6 py-2">
        <EditableRow label="Filename" value={view.filename} editable={editing} onChange={(v) => patchDraft({ filename: v })} />
        <EditableRow label="Driver" value={view.driver} editable={editing} onChange={(v) => patchDraft({ driver: v })} />
        <EditableRow label="Vehicle" value={view.vehicle} editable={editing} onChange={(v) => patchDraft({ vehicle: v })} />
        <EditableRow label="Track" value={view.track} editable={editing} onChange={(v) => patchDraft({ track: v })} />
        <EditableRow label="Date" value={metadata.date} editable={false} onChange={() => {}} />
        <EditableRow label="Notes" value={view.notes} editable={editing} multiline onChange={(v) => patchDraft({ notes: v })} />
        <EditableRow label="Championship" value={metadata.championship} editable={false} onChange={() => {}} />
        <EditableRow label="Duration" value={formatDuration(durationMs)} editable={false} onChange={() => {}} />
        <EditableRow label="Laps" value={lapCount > 0 ? String(lapCount) : ''} editable={false} onChange={() => {}} />
        <EditableRow label="Source" value={SOURCE_LABELS[source]} editable={false} onChange={() => {}} />
      </div>

      {error && (
        <div role="alert" className="mx-6 mb-2 px-3 py-2 rounded-md text-xs bg-red-500/10 text-red-500 dark:text-red-400 border border-red-500/20">
          {error}
        </div>
      )}

      {editing && (
        <div className="flex justify-end gap-2 px-6 pb-5 pt-3 border-t border-border">
          <button
            onClick={handleCancel}
            disabled={saving}
            className="px-3.5 py-1.5 rounded-md text-xs font-medium text-muted-foreground border border-border hover:text-foreground hover:bg-muted/50 transition-colors"
          >
            Cancel
          </button>
          <button
            onClick={handleSave}
            disabled={saving}
            className="px-3.5 py-1.5 rounded-md text-xs font-medium bg-primary text-white hover:bg-primary/90 transition-colors disabled:opacity-50"
          >
            {saving ? 'Saving...' : 'Save'}
          </button>
        </div>
      )}
    </Modal>
  );
}

function EditableRow({
  label,
  value,
  editable,
  onChange,
  multiline = false,
}: {
  label: string;
  value: string;
  editable: boolean;
  onChange: (v: string) => void;
  multiline?: boolean;
}) {
  const [hovered, setHovered] = useState(false);
  const inputRef = useRef<HTMLInputElement & HTMLTextAreaElement>(null);

  const isEmpty = !value || value === 'Unknown';
  const displayValue = isEmpty ? '—' : value;

  if (!editable) {
    return (
      <div className="flex justify-between items-start gap-4 py-3.5 border-b border-border/30 last:border-b-0">
        <span className="text-[13px] text-muted-foreground">{label}</span>
        <span
          className={`text-[13px] font-medium text-right ${multiline ? 'whitespace-pre-wrap max-w-[70%]' : ''} ${
            isEmpty ? 'text-muted-foreground' : 'text-foreground'
          }`}
        >
          {displayValue}
        </span>
      </div>
    );
  }

  const inputClass = `text-[13px] font-medium text-right bg-transparent border-none outline-none text-foreground placeholder:text-muted-foreground w-[60%] ${
    isEmpty ? 'text-muted-foreground italic' : ''
  }`;

  return (
    <div
      className={`flex justify-between items-start gap-4 py-3.5 border-b border-border/30 last:border-b-0 rounded-md -mx-2 px-2 transition-colors cursor-text ${
        hovered ? 'bg-primary/5' : ''
      }`}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onClick={() => inputRef.current?.focus()}
    >
      <span className="text-[13px] text-muted-foreground">{label}</span>
      {multiline ? (
        <textarea
          ref={inputRef}
          aria-label={label}
          rows={3}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          className={`${inputClass} resize-y`}
          placeholder="Not set"
        />
      ) : (
        <input
          ref={inputRef}
          aria-label={label}
          type="text"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          className={inputClass}
          placeholder="Not set"
        />
      )}
    </div>
  );
}
