import { useId, useState } from 'react';
import { X } from 'lucide-react';
import { Modal } from './Modal';
import { EVENT_TYPES, WEATHER, type SessionDetails } from '../lib/api';
import { choiceError, withOwnValues } from '../lib/detailValue';
import { ChoiceField } from './ChoiceField';

export interface DetailSuggestions {
  tracks: string[];
  drivers: string[];
  cars: string[];
  /** Event types and weather the team added to the fixed lists. */
  eventTypes?: string[];
  weathers?: string[];
}

interface UploadDetailsDialogProps {
  /** 'upload' asks before sending to the team; 'edit' changes a team session's details. */
  mode: 'upload' | 'edit';
  /** How many sessions get these details. */
  count: number;
  initial: Partial<SessionDetails>;
  /** Names already used on the team server, so "Lot" doesn't also become "lot". */
  suggestions: DetailSuggestions;
  onSubmit: (details: SessionDetails) => Promise<void>;
  onClose: () => void;
}

const inputCls =
  'w-full h-8 px-2.5 rounded-md text-[13px] bg-muted/60 border border-border text-foreground ' +
  'focus:outline-none focus:border-primary/50 focus:bg-background';

/** The details the team searches on. Event type, track and driver are required. */
export function UploadDetailsDialog({ mode, count, initial, suggestions, onSubmit, onClose }: UploadDetailsDialogProps) {
  const ids = useId();
  const [draft, setDraft] = useState<SessionDetails>({
    event_type: initial.event_type ?? '',
    track_name: initial.track_name ?? '',
    driver_name: initial.driver_name ?? '',
    vehicle_name: initial.vehicle_name ?? '',
    weather: initial.weather ?? '',
    notes: initial.notes ?? '',
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const set = <K extends keyof SessionDetails>(key: K, value: SessionDetails[K]) =>
    setDraft(d => ({ ...d, [key]: value }));
  const eventTypes = withOwnValues(EVENT_TYPES, [...(suggestions.eventTypes ?? []), initial.event_type]);
  const weathers = withOwnValues(WEATHER, [...(suggestions.weathers ?? []), initial.weather]);
  const complete = draft.event_type.trim() !== '' && draft.track_name.trim() !== '' && draft.driver_name.trim() !== '';
  const valid = !choiceError(draft.event_type) && !choiceError(draft.weather);

  /** Typed in other capitals, a listed value keeps its listed spelling. */
  const listed = (value: string, options: string[]) =>
    options.find(o => o.toLowerCase() === value.trim().toLowerCase()) ?? value.trim();

  const submit = async () => {
    if (!complete || !valid || busy) return;
    setBusy(true);
    setError(null);
    try {
      await onSubmit({
        ...draft,
        event_type: listed(draft.event_type, eventTypes),
        weather: listed(draft.weather, weathers),
        track_name: draft.track_name.trim(),
        driver_name: draft.driver_name.trim(),
        vehicle_name: draft.vehicle_name.trim(),
        notes: draft.notes.trim(),
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save the details');
      setBusy(false);
    }
  };

  const label = (text: string, required = false) => (
    <span className="block text-xs font-medium text-muted-foreground mb-1">
      {text}{required && <span className="text-red-500"> *</span>}
    </span>
  );
  const textField = (key: 'track_name' | 'driver_name' | 'vehicle_name', text: string, options: string[], required: boolean) => (
    <label className="block">
      {label(text, required)}
      <input
        aria-label={text}
        className={inputCls}
        value={draft[key]}
        maxLength={200}
        list={`${ids}-${key}`}
        onChange={e => set(key, e.target.value)}
      />
      <datalist id={`${ids}-${key}`}>
        {options.map(o => <option key={o} value={o} />)}
      </datalist>
    </label>
  );

  const title = mode === 'upload'
    ? `Upload ${count === 1 ? 'session' : `${count} sessions`} to the team`
    : 'Edit session details';

  return (
    <Modal onClose={onClose} closeOnEscape={!busy} className="w-[480px] max-h-[88vh] overflow-y-auto">
      <div className="flex items-center justify-between px-6 pt-5 pb-4 border-b border-border">
        <span className="text-[15px] font-semibold text-foreground">{title}</span>
        <button onClick={onClose} aria-label="Close" className="p-1 rounded text-muted-foreground hover:text-foreground">
          <X className="w-4 h-4" />
        </button>
      </div>

      <form
        className="px-6 py-4 grid grid-cols-2 gap-3"
        onSubmit={e => { e.preventDefault(); submit(); }}
      >
        {mode === 'upload' && count > 1 && (
          <p className="col-span-2 text-xs text-muted-foreground">
            These details go on all {count} sessions. Each keeps its own date from the logger.
          </p>
        )}
        <div>
          {label('Event type', true)}
          <ChoiceField
            label="Event type" blank="Choose…" className={inputCls} options={eventTypes}
            value={draft.event_type} onChange={v => set('event_type', v)}
          />
        </div>
        <div>
          {label('Weather')}
          <ChoiceField
            label="Weather" blank="Not set" className={inputCls} options={weathers}
            value={draft.weather} onChange={v => set('weather', v)}
          />
        </div>
        {textField('track_name', 'Track', suggestions.tracks, true)}
        {textField('driver_name', 'Driver', suggestions.drivers, true)}
        <div className="col-span-2">{textField('vehicle_name', 'Car', suggestions.cars, false)}</div>
        <label className="block col-span-2">
          {label('Notes')}
          <textarea
            aria-label="Notes"
            className={`${inputCls} h-20 py-1.5 resize-none`}
            value={draft.notes}
            maxLength={10_000}
            onChange={e => set('notes', e.target.value)}
          />
        </label>
        {!complete && (
          <p className="col-span-2 text-xs text-muted-foreground">Event type, track and driver are required.</p>
        )}
        {error && (
          <div role="alert" className="col-span-2 px-3 py-2 rounded-md text-xs bg-red-500/10 text-red-500 dark:text-red-400 border border-red-500/20">
            {error}
          </div>
        )}
        <div className="col-span-2 flex justify-end gap-2 pt-1">
          <button
            type="button"
            onClick={onClose}
            className="px-3.5 py-1.5 rounded-md text-xs font-medium text-muted-foreground border border-border hover:text-foreground hover:bg-muted/50"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={!complete || !valid || busy}
            className="px-3.5 py-1.5 rounded-md text-xs font-medium bg-primary text-white hover:bg-primary/90 disabled:opacity-50"
          >
            {mode === 'upload' ? (busy ? 'Uploading…' : 'Upload') : (busy ? 'Saving…' : 'Save')}
          </button>
        </div>
      </form>
    </Modal>
  );
}
