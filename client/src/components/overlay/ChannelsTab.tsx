import { useMemo, useState } from 'react';
import type { SourceChannel } from '../../lib/overlayItems';

interface ChannelsTabProps {
  channels: SourceChannel[];
  onToggle: (id: number, color: string) => void;
}

/** Every channel in the log with a switch that opens it on the graph, and so on the video. */
export function ChannelsTab({ channels, onToggle }: ChannelsTabProps) {
  const [search, setSearch] = useState('');
  const shown = useMemo(() => {
    const query = search.trim().toLowerCase();
    return channels
      .filter((c) => c.hasData)
      .filter((c) => !query || c.name.toLowerCase().includes(query) || c.label.toLowerCase().includes(query))
      .sort((a, b) => Number(b.isOpen) - Number(a.isOpen) || a.name.localeCompare(b.name));
  }, [channels, search]);

  return (
    <div className="space-y-1.5">
      <p className="text-xs text-muted-foreground">Opening a channel here adds it to the graph too.</p>
      <input
        aria-label="Search channels"
        value={search}
        placeholder="Search channels"
        onChange={(e) => setSearch(e.target.value)}
        className="w-full h-7 px-1.5 rounded-md bg-background border border-border text-xs text-foreground"
      />
      {shown.length === 0 && <p className="text-xs text-muted-foreground p-1">No channels match.</p>}
      <ul className="space-y-0.5">
        {shown.map((channel) => (
          <li key={channel.id}>
            <label className="flex items-center gap-1.5 rounded px-1 py-0.5 text-xs hover:bg-muted cursor-pointer">
              <input
                type="checkbox"
                checked={channel.isOpen}
                onChange={() => onToggle(channel.id, channel.color)}
                aria-label={`Open ${channel.name}`}
              />
              <span className="inline-block h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: channel.color }} />
              <span className="truncate text-foreground">{channel.name}</span>
              {channel.label !== channel.name && <span className="truncate text-muted-foreground">{channel.label}</span>}
              {channel.units && <span className="ml-auto shrink-0 text-muted-foreground">{channel.units}</span>}
            </label>
          </li>
        ))}
      </ul>
    </div>
  );
}
