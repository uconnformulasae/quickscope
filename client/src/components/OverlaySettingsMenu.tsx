import { useEffect, useRef, useState } from 'react';
import { SlidersHorizontal } from 'lucide-react';
import { settingFor } from '../lib/overlaySettings';
import type { OverlaySource } from '../lib/overlaySource';
import type { VideoOverlay } from '../lib/useVideoOverlay';
import type { OverlayChannel } from '../lib/videoOverlay';
import { ChannelSetupRow } from './overlay/ChannelSetupRow';
import { ChannelsTab } from './overlay/ChannelsTab';
import { ItemsTab } from './overlay/ItemsTab';
import { LayoutsTab } from './overlay/LayoutsTab';

type Tab = 'look' | 'channels' | 'items' | 'layouts';

const TABS: { tab: Tab; label: string; needsSource?: boolean }[] = [
  { tab: 'look', label: 'On video' },
  { tab: 'channels', label: 'Channels', needsSource: true },
  { tab: 'items', label: 'Items', needsSource: true },
  { tab: 'layouts', label: 'Layouts' },
];

interface OverlaySettingsMenuProps {
  /** Open chart channels, before any overlay setup is applied. */
  channels: OverlayChannel[];
  overlay: VideoOverlay;
  /** The open log. Without it only the open channels' look can be changed. */
  source?: OverlaySource | null;
}

/** Everything about the overlay: how channels look, which are open, added items and saved layouts. */
export function OverlaySettingsMenu({ channels, overlay, source = null }: OverlaySettingsMenuProps) {
  const [isOpen, setIsOpen] = useState(false);
  const [tab, setTab] = useState<Tab>('look');
  const rootRef = useRef<HTMLDivElement>(null);
  const { settings, items, presets, layout } = overlay;

  useEffect(() => {
    if (!isOpen) return;
    const closeOutside = (e: MouseEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setIsOpen(false);
    };
    const closeOnEscape = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setIsOpen(false);
    };
    document.addEventListener('mousedown', closeOutside);
    document.addEventListener('keydown', closeOnEscape);
    return () => {
      document.removeEventListener('mousedown', closeOutside);
      document.removeEventListener('keydown', closeOnEscape);
    };
  }, [isOpen]);

  const tabs = TABS.filter((t) => !t.needsSource || source);

  return (
    <div ref={rootRef} className="relative flex items-center">
      <button
        type="button"
        onClick={() => setIsOpen((open) => !open)}
        aria-expanded={isOpen}
        aria-label="Overlay settings"
        title="Choose what shows on the video and how"
        className="text-foreground/80 hover:text-foreground"
      >
        <SlidersHorizontal className="w-3.5 h-3.5" />
      </button>
      {isOpen && (
        <div
          role="dialog"
          aria-label="Overlay settings"
          className="absolute right-0 top-6 z-30 w-96 max-h-[28rem] flex flex-col rounded-md border border-border bg-popover shadow-lg"
        >
          <div role="tablist" aria-label="Overlay settings sections" className="flex gap-1 border-b border-border p-1">
            {tabs.map(({ tab: id, label }) => (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={tab === id}
                onClick={() => setTab(id)}
                className={`flex-1 h-6 rounded text-xs ${
                  tab === id ? 'bg-primary/20 text-primary-text font-medium' : 'text-foreground/80 hover:bg-muted'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
          <div role="tabpanel" className="overflow-y-auto p-2 space-y-2">
            {tab === 'look' && (channels.length === 0 ? (
              <p className="text-xs text-muted-foreground p-1">
                Open channels in the Channels tab or the chart to set them up here.
              </p>
            ) : (
              channels.map((channel) => (
                <ChannelSetupRow
                  key={channel.id}
                  channel={channel}
                  setting={settingFor(settings.settings, channel.label)}
                  onChange={(patch) => settings.update(channel.label, patch)}
                  onReset={() => settings.reset(channel.label)}
                />
              ))
            ))}
            {tab === 'channels' && source && <ChannelsTab channels={source.channels} onToggle={source.toggleChannel} />}
            {tab === 'items' && source && (
              <ItemsTab
                items={items.items}
                channels={source.channels}
                onAdd={items.addItem}
                onRemove={items.removeItem}
                onSetChannel={items.setItemChannel}
              />
            )}
            {tab === 'layouts' && (
              <LayoutsTab
                saved={presets.saved}
                onSave={presets.save}
                onApply={presets.apply}
                onApplyBuiltIn={presets.applyBuiltIn}
                onDelete={presets.remove}
                onResetPositions={layout.resetLayouts}
              />
            )}
          </div>
        </div>
      )}
    </div>
  );
}
