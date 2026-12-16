import { useEffect, useState } from 'react';

interface NumberSettingInputProps {
  label: string;
  /** Accessible name, e.g. "Max for S8_RPM". */
  ariaLabel: string;
  /** Null means unset. */
  value: number | null;
  placeholder: string;
  onCommit: (value: number | null) => void;
}

/** A number typed on blur or Enter. Blank clears it; anything unparseable reverts. */
export function NumberSettingInput({ label, ariaLabel, value, placeholder, onCommit }: NumberSettingInputProps) {
  const saved = value == null ? '' : String(value);
  const [draft, setDraft] = useState(saved);
  useEffect(() => setDraft(saved), [saved]);

  const commit = () => {
    const text = draft.trim();
    if (text === '') {
      if (value != null) onCommit(null);
      return;
    }
    const parsed = Number(text);
    if (Number.isFinite(parsed)) onCommit(parsed);
    else setDraft(saved);
  };

  return (
    <label className="flex items-center gap-1 flex-1 min-w-0">
      {label}
      <input
        aria-label={ariaLabel}
        value={draft}
        placeholder={placeholder}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') commit();
        }}
        className="w-full min-w-0 h-7 px-1.5 rounded-md bg-background border border-border text-foreground tabular"
      />
    </label>
  );
}
