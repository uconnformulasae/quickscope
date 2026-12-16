/** Values drawn over the video: each open channel at the frame's session time. */
import { interpolateValue } from './chart-utils';
import type { DisplaySamplesFn } from './useDisplaySamples';
import type { ActiveChannel, DerivedChannel } from './useXRKStore';
import type { ChannelSample, XRKSession } from './xrk-parser';

export interface OverlayChannel {
  id: number;
  label: string;
  unit: string;
  color: string;
  /** Already converted to the display unit, like the chart's. */
  samples: ChannelSample[];
}

export const NO_VALUE = '—';

/** The chart's open channels, resolved and converted the same way the chart does. */
export function buildOverlayChannels(
  activeChannels: ActiveChannel[],
  session: XRKSession,
  derivedChannels: DerivedChannel[],
  derivedSamples: Map<number, ChannelSample[]> | undefined,
  display: DisplaySamplesFn,
): OverlayChannel[] {
  return activeChannels.flatMap((ac) => {
    const channel = session.channels.get(ac.channelId);
    if (channel) {
      const shown = display(ac.channelId, channel.shortName, channel.units, session.samples.get(ac.channelId) ?? []);
      return [{ id: ac.channelId, label: channel.shortName, unit: shown.unit, color: ac.color, samples: shown.samples }];
    }
    const derived = derivedChannels.find((d) => d.id === ac.channelId);
    if (!derived) return [];
    const shown = display(ac.channelId, derived.name, derived.units, derivedSamples?.get(ac.channelId) ?? []);
    return [{ id: ac.channelId, label: derived.name, unit: shown.unit, color: ac.color, samples: shown.samples }];
  });
}

/** Session time for a video frame, unclamped, so frames outside the log can say so. */
export function overlaySessionTime(videoTimeSec: number, offsetSec: number): number {
  return videoTimeSec - offsetSec;
}

export function isInsideLog(sessionTimeSec: number, sessionDurationSec: number): boolean {
  return sessionTimeSec >= 0 && sessionTimeSec <= sessionDurationSec;
}

/** Fewer decimals for bigger numbers, so a readout keeps a steady width. */
export function formatOverlayValue(value: number | null): string {
  if (value == null || !Number.isFinite(value)) return NO_VALUE;
  const magnitude = Math.abs(value);
  if (magnitude >= 100) return value.toFixed(0);
  if (magnitude >= 10) return value.toFixed(1);
  return value.toFixed(2);
}

/** One channel's value at a session time. Outside the log there is no value. */
export function overlayValue(
  channel: OverlayChannel,
  sessionTimeSec: number,
  sessionDurationSec: number,
): number | null {
  if (!isInsideLog(sessionTimeSec, sessionDurationSec)) return null;
  return interpolateValue(channel.samples, sessionTimeSec * 1000);
}

export function overlayValueText(
  channel: OverlayChannel,
  sessionTimeSec: number,
  sessionDurationSec: number,
): string {
  return formatOverlayValue(overlayValue(channel, sessionTimeSec, sessionDurationSec));
}
