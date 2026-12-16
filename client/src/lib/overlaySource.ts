import type { GPSData } from './api';
import type { LapWindow } from './lap-compare';
import type { SourceChannel } from './overlayItems';
import type { ChannelSample } from './xrk-parser';

/** One channel's data in display units. */
export interface OverlaySeries {
  name: string;
  label: string;
  unit: string;
  samples: ChannelSample[];
}

/** Everything the video overlay reads from the open log. */
export interface OverlaySource {
  /** Changes when a different log opens. */
  sessionKey: string;
  channels: SourceChannel[];
  /** Display-unit data for a channel, or null until it has loaded. */
  seriesFor: (name: string) => OverlaySeries | null;
  /** Fetches channels the log has but hasn't loaded yet. */
  ensureLoaded: (names: string[]) => void;
  /** Opens or closes a channel on the graph (and so on the overlay). */
  toggleChannel: (id: number, color: string) => void;
  laps: LapWindow[];
  loadGps: () => Promise<GPSData | null>;
}
