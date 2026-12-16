import { useState } from 'react';
import type { OverlayItemKind } from '../../lib/overlayItems';
import { BUILT_IN_PRESETS, type OverlayPreset } from '../../lib/overlayPresets';

interface LayoutsTabProps {
  saved: Record<string, OverlayPreset>;
  onSave: (name: string) => void;
  onApply: (preset: OverlayPreset) => void;
  onApplyBuiltIn: (kinds: OverlayItemKind[]) => void;
  onDelete: (name: string) => void;
  onResetPositions: () => void;
}

const buttonClass = 'h-7 px-2 rounded-md text-xs text-foreground/80 hover:bg-muted';

/** Save the whole overlay setup under a name, load it back, or start from a built-in set. */
export function LayoutsTab({ saved, onSave, onApply, onApplyBuiltIn, onDelete, onResetPositions }: LayoutsTabProps) {
  const [name, setName] = useState('');
  const names = Object.keys(saved).sort((a, b) => a.localeCompare(b));
  const save = () => {
    if (!name.trim()) return;
    onSave(name);
    setName('');
  };

  return (
    <div className="space-y-3 text-xs">
      <section className="space-y-1">
        <h3 className="font-medium text-foreground">Save this setup</h3>
        <div className="flex gap-1.5">
          <input
            aria-label="Layout name"
            value={name}
            placeholder="e.g. Endurance driver view"
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') save();
            }}
            className="flex-1 min-w-0 h-7 px-1.5 rounded-md bg-background border border-border text-foreground"
          />
          <button type="button" onClick={save} disabled={!name.trim()} className={`${buttonClass} bg-primary/15 text-primary-text disabled:opacity-50`}>
            Save
          </button>
        </div>
        <p className="text-muted-foreground">Keeps channel styles, added items and positions. Saving with an existing name replaces it.</p>
      </section>

      {names.length > 0 && (
        <section className="space-y-1">
          <h3 className="font-medium text-foreground">Saved</h3>
          <ul className="space-y-0.5">
            {names.map((presetName) => (
              <li key={presetName} className="flex items-center gap-1.5">
                <span className="flex-1 truncate text-foreground">{presetName}</span>
                <button type="button" onClick={() => onApply(saved[presetName])} className={buttonClass}>Load</button>
                <button type="button" onClick={() => onDelete(presetName)} className={`${buttonClass} hover:text-red-500`}>Delete</button>
              </li>
            ))}
          </ul>
        </section>
      )}

      <section className="space-y-1">
        <h3 className="font-medium text-foreground">Start from</h3>
        <ul className="space-y-0.5">
          {BUILT_IN_PRESETS.map((preset) => (
            <li key={preset.name} className="flex items-center gap-1.5">
              <span className="flex-1 min-w-0">
                <span className="text-foreground">{preset.name}</span>
                <span className="block truncate text-muted-foreground">{preset.description}</span>
              </span>
              <button type="button" onClick={() => onApplyBuiltIn(preset.kinds)} className={buttonClass}>Use</button>
            </li>
          ))}
        </ul>
        <p className="text-muted-foreground">Replaces the added items; channel styles stay.</p>
      </section>

      <button type="button" onClick={onResetPositions} className={buttonClass}>Reset positions</button>
    </div>
  );
}
