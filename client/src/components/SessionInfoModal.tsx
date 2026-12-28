import { useState, useRef, useCallback } from 'react';
import { X } from 'lucide-react';
import { renameSession } from '../lib/api';
import type { LocalSession } from '../lib/api';
import { Modal } from './Modal';

const SOURCE_LABELS: Record<LocalSession['source'], string> = {
  manual_upload: 'Manual upload',
  aim_device: 'AiM device',
};

interface SessionInfoModalProps {
  sessionId: string;
  /** Only the fields this dialog shows; a full XRKSession metadata fits. */
  metadata: {
    driver: string;
    vehicle: string;
    venue: string;
    date: string;
    championship: string;
  };
  durationMs: number;
  lapCount: number;
  fileName: string;
  source: LocalSession['source'];
  onClose: () => void;
  onFileRenamed?: (newFileName: string) => void;
}

function formatDuration(ms: number): string {
  // Round before splitting, so 119.996 s carries into 2:00.00 instead of 1:60.00.
  const centis = Math.round(ms / 10);
  const min = Math.floor(centis / 6000);
  const sec = ((centis % 6000) / 100).toFixed(2);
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
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [editFilename, setEditFilename] = useState(fileName);

  const startEditing = () => {
    setEditFilename(fileName);
    setEditing(true);
  };

  const handleCancel = () => {
    setError(null);
    setEditing(false);
  };

  const handleSave = useCallback(async () => {
    if (editFilename === fileName) {
      setEditing(false);
      return;
    }

    setSaving(true);
    setError(null);
    try {
      await renameSession(sessionId, editFilename);
      onFileRenamed?.(editFilename);
      setEditing(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save');
    } finally {
      setSaving(false);
    }
  }, [editFilename, fileName, sessionId, onFileRenamed]);

  const fields: [label: string, value: string][] = [
    ['Driver', metadata.driver],
    ['Vehicle', metadata.vehicle],
    ['Track', metadata.venue],
    ['Date', metadata.date],
    ['Championship', metadata.championship],
    ['Duration', formatDuration(durationMs)],
    ['Laps', lapCount > 0 ? String(lapCount) : '\u2014'],
    ['Source', SOURCE_LABELS[source]],
  ];

  return (
    <Modal onClose={onClose} className="w-[520px] overflow-hidden">
      <div className="flex items-center justify-between px-6 pt-5 pb-4 border-b border-border">
        <span className="text-[15px] font-semibold text-foreground">Session Info</span>
        <div className="flex items-center gap-2">
          {!editing && (
            <button
              onClick={startEditing}
              className="px-3.5 py-1 rounded-md bg-primary/10 text-primary-text text-xs font-medium hover:bg-primary/20 transition-colors"
            >
              Rename
            </button>
          )}
          <button
            onClick={onClose}
            className="p-1 rounded text-muted-foreground hover:text-foreground transition-colors"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>

      <div className="px-6 py-2">
        {editing
          ? <FilenameInput value={editFilename} onChange={setEditFilename} />
          : <InfoRow label="Filename" value={fileName} />}
        {fields.map(([label, value]) => <InfoRow key={label} label={label} value={value} />)}
      </div>

      {error && (
        <div className="mx-6 mb-2 px-3 py-2 rounded-md text-xs bg-red-500/10 text-red-500 dark:text-red-400 border border-red-500/20">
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

const ROW = 'flex justify-between items-center py-3.5 border-b border-border/30 last:border-b-0';

const isBlank = (value: string) => !value || value === 'Unknown';

function InfoRow({ label, value }: { label: string; value: string }) {
  return (
    <div className={ROW}>
      <span className="text-[13px] text-muted-foreground">{label}</span>
      <span className={`text-[13px] font-medium ${isBlank(value) ? 'text-muted-foreground' : 'text-foreground'}`}>
        {isBlank(value) ? '\u2014' : value}
      </span>
    </div>
  );
}

function FilenameInput({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const inputRef = useRef<HTMLInputElement>(null);
  return (
    <div
      className={`${ROW} rounded-md -mx-2 px-2 transition-colors cursor-text hover:bg-primary/5`}
      onClick={() => inputRef.current?.focus()}
    >
      <span className="text-[13px] text-muted-foreground">Filename</span>
      <input
        ref={inputRef}
        type="text"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className={`text-[13px] font-medium text-right bg-transparent border-none outline-none text-foreground placeholder:text-muted-foreground w-[60%] ${
          isBlank(value) ? 'text-muted-foreground italic' : ''
        }`}
        placeholder="Not set"
      />
    </div>
  );
}
