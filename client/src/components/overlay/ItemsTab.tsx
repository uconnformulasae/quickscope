import { useMemo } from 'react';
import {
  itemKindDef, OVERLAY_ITEM_KINDS, resolveItemChannels, type OverlayItem, type OverlayItemKind, type SourceChannel,
} from '../../lib/overlayItems';

interface ItemsTabProps {
  items: OverlayItem[];
  channels: SourceChannel[];
  onAdd: (kind: OverlayItemKind) => void;
  onRemove: (id: string) => void;
  onSetChannel: (id: string, slot: string, channelName: string) => void;
}

const selectClass = 'w-full min-w-0 h-7 px-1 rounded-md bg-background border border-border text-xs text-foreground';

/** Items built from several channels. Each picks its channels itself; any slot can be pointed elsewhere. */
export function ItemsTab({ items, channels, onAdd, onRemove, onSetChannel }: ItemsTabProps) {
  const withData = useMemo(
    () => channels.filter((c) => c.hasData).sort((a, b) => a.name.localeCompare(b.name)),
    [channels],
  );

  return (
    <div className="space-y-2">
      <select
        aria-label="Add an item"
        value=""
        onChange={(e) => {
          if (e.target.value) onAdd(e.target.value as OverlayItemKind);
        }}
        className={selectClass}
      >
        <option value="">Add an item…</option>
        {OVERLAY_ITEM_KINDS.map((def) => (
          <option key={def.kind} value={def.kind} title={def.description}>{def.label}</option>
        ))}
      </select>
      {items.length === 0 && (
        <p className="text-xs text-muted-foreground p-1">
          Add a G-G diagram, pedals, track map, lap timer and more. They find their channels on their own.
        </p>
      )}
      {items.map((item) => {
        const def = itemKindDef(item.kind);
        const resolved = resolveItemChannels(item, channels);
        return (
          <div key={item.id} role="group" aria-label={`${def.label} item`} className="rounded border border-border/60 p-2 space-y-1.5">
            <div className="flex items-center gap-1.5 text-xs">
              <span className="font-medium text-foreground flex-1 truncate" title={def.description}>{def.label}</span>
              <button type="button" onClick={() => onRemove(item.id)} className="text-muted-foreground hover:text-red-500">
                Remove
              </button>
            </div>
            {def.slots.length === 0 && <p className="text-xs text-muted-foreground">{def.description}</p>}
            {def.slots.map((slot) => {
              const picked = item.channels[slot.key] ?? '';
              const auto = resolved[slot.key];
              const autoLabel = slot.roles || slot.pattern
                ? `Auto${!picked && auto ? ` (${auto})` : ''}${!auto ? ' (none found)' : ''}`
                : 'None';
              return (
                <label key={slot.key} className="flex items-center gap-2 text-xs text-muted-foreground">
                  <span className="w-24 shrink-0 truncate">{slot.label}</span>
                  <select
                    aria-label={`${def.label} ${slot.label}`}
                    value={picked}
                    onChange={(e) => onSetChannel(item.id, slot.key, e.target.value)}
                    className={selectClass}
                  >
                    <option value="">{autoLabel}</option>
                    {withData.map((c) => (
                      <option key={c.name} value={c.name}>{c.label !== c.name ? `${c.name} · ${c.label}` : c.name}</option>
                    ))}
                  </select>
                </label>
              );
            })}
          </div>
        );
      })}
    </div>
  );
}
