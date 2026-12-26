import { usePreferences } from '../lib/usePreferences';
import { overrideUnitOptions, resolveDisplayUnit } from '../lib/units';

interface ChannelUnitSelectProps {
  shortName: string;
  rawUnit: string;
  /** Set on an active-channel chip: tints the select and drops the static label. */
  chipColor?: string;
}

const SELECT_CLS = 'flex-shrink-0 rounded border border-border/60 bg-muted/40 px-1 py-0 text-xs outline-none cursor-pointer hover:border-muted-foreground/40 focus:ring-1 focus:ring-ring';
const CHIP_CLS = 'mr-1 bg-transparent border-0 hover:border-0 focus:ring-0';

/** Unit label for a channel row or chip; a dropdown when other units exist. */
export function ChannelUnitSelect({ shortName, rawUnit, chipColor }: ChannelUnitSelectProps) {
  const { prefs, update } = usePreferences();
  if (!rawUnit) return null;

  const defaultUnit = resolveDisplayUnit(shortName, rawUnit, { unitSystem: prefs.unitSystem, unitOverrides: {} });
  const unitOptions = overrideUnitOptions(rawUnit, defaultUnit);
  const override = prefs.unitOverrides[shortName];

  // No options means the unit has no alias, so it is shown exactly as logged.
  if (unitOptions.length === 0) {
    if (chipColor) return null;
    return <span className="text-xs text-muted-foreground flex-shrink-0">{rawUnit}</span>;
  }

  // The row's whole body is a toggle button, so clicks on the select must not reach it.
  const stop = (e: { stopPropagation: () => void }) => e.stopPropagation();
  const pick = (unit: string) => {
    const next = { ...prefs.unitOverrides };
    if (unit) next[shortName] = unit; else delete next[shortName];
    update({ unitOverrides: next });
  };

  return (
    <select
      aria-label={`${shortName} unit`}
      value={override && unitOptions.includes(override) ? override : ''}
      onClick={stop}
      onPointerDown={stop}
      onChange={e => pick(e.target.value)}
      className={`${SELECT_CLS} ${chipColor ? CHIP_CLS : ''}`}
      style={chipColor ? { color: chipColor } : undefined}
    >
      <option value="">{defaultUnit}</option>
      {unitOptions.map(u => <option key={u} value={u}>{u}</option>)}
    </select>
  );
}
