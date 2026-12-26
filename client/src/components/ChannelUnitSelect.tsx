import type { CSSProperties } from 'react';
import { usePreferences } from '../lib/usePreferences';
import { overrideUnitOptions, resolveDisplayUnit } from '../lib/units';

interface ChannelUnitSelectProps {
  shortName: string;
  rawUnit: string;
  /** Merged into the select when convertible; ignored for the static label. */
  selectClassName?: string;
  selectStyle?: CSSProperties;
  labelClassName?: string;
  /** When false, shows nothing if the channel has no alternate units (active chips). */
  showStaticLabel?: boolean;
}

/** Unit label for a channel row or chip; a dropdown when other units exist. */
export function ChannelUnitSelect({
  shortName,
  rawUnit,
  selectClassName = '',
  selectStyle,
  labelClassName = 'text-xs text-muted-foreground flex-shrink-0',
  showStaticLabel = true,
}: ChannelUnitSelectProps) {
  const { prefs, update } = usePreferences();
  if (!rawUnit) return null;

  const defaultUnit = resolveDisplayUnit(shortName, rawUnit, { unitSystem: prefs.unitSystem, unitOverrides: {} });
  const unitOptions = overrideUnitOptions(rawUnit, defaultUnit);
  const override = prefs.unitOverrides[shortName];

  // No options means the unit has no alias, so it is shown exactly as logged.
  if (unitOptions.length === 0) {
    if (!showStaticLabel) return null;
    return <span className={labelClassName}>{rawUnit}</span>;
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
      className={`flex-shrink-0 rounded border border-border/60 bg-muted/40 px-1 py-0 text-xs outline-none cursor-pointer hover:border-muted-foreground/40 focus:ring-1 focus:ring-ring ${selectClassName}`}
      style={selectStyle}
    >
      <option value="">{defaultUnit}</option>
      {unitOptions.map(u => <option key={u} value={u}>{u}</option>)}
    </select>
  );
}