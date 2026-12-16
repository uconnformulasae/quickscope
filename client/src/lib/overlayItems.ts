/**
 * Overlay items built from several channels (G-G diagram, pedals, track map…).
 * Unlike per-channel gauges they don't need the channels open on the graph:
 * each slot picks a channel by its dictionary role, then by name, and the
 * user can point it at any other channel.
 */

export type OverlayItemKind =
  | 'gg' | 'pedals' | 'inputTrace' | 'steering' | 'gear' | 'trackMap' | 'lapTimer'
  | 'delta' | 'sectors' | 'power';

export interface ItemSlot {
  key: string;
  label: string;
  /** Dictionary roles in preference order. */
  roles?: string[];
  /** Matched against the channel name lowercased with spaces, `_` and `-` removed. */
  pattern?: RegExp;
  optional?: boolean;
}

export interface OverlayItemKindDef {
  kind: OverlayItemKind;
  label: string;
  description: string;
  slots: ItemSlot[];
  /** Width over height of the drawing. */
  aspect: number;
  /** Default height as a fraction of the video height. */
  size: number;
}

export interface OverlayItem {
  id: string;
  kind: OverlayItemKind;
  /** Slot key → channel name. Missing or blank means pick automatically. */
  channels: Record<string, string>;
}

/** A channel the overlay can draw from: every channel in the log plus derived ones. */
export interface SourceChannel {
  id: number;
  name: string;
  /** Plain-English name from the channel dictionary. */
  label: string;
  units: string;
  color: string;
  role?: string;
  roleRank?: number;
  /** False when the logger recorded nothing for it. */
  hasData: boolean;
  isOpen: boolean;
}

const THROTTLE: ItemSlot = { key: 'throttle', label: 'Throttle', roles: ['throttle'], pattern: /throttle|tps/ };
const BRAKE: ItemSlot = {
  key: 'brake', label: 'Brake', roles: ['brake_pressure_front', 'brake_pressure_rear'], pattern: /brake.*pres|brkpres/,
};
const STEERING: ItemSlot = { key: 'steering', label: 'Steering', roles: ['steering'], pattern: /steer|swa$/ };
const SPEED: ItemSlot = { key: 'speed', label: 'Speed', roles: ['gps_speed', 'wheel_speed'], pattern: /gpsspeed|speed$/ };
export const OVERLAY_ITEM_KINDS: OverlayItemKindDef[] = [
  {
    kind: 'gg', label: 'G-G diagram', aspect: 1, size: 0.34,
    description: 'Cornering and braking/accel G as a dot with a trail',
    slots: [
      { key: 'lat', label: 'Lateral G', roles: ['lat_accel'], pattern: /^lateralacc|latacc|lateralg/ },
      { key: 'long', label: 'Longitudinal G', roles: ['long_accel'], pattern: /^inlineacc|longacc|longitudinalg/ },
    ],
  },
  {
    kind: 'pedals', label: 'Pedals', aspect: 0.55, size: 0.3,
    description: 'Throttle and brake as two vertical bars',
    slots: [THROTTLE, BRAKE],
  },
  {
    kind: 'inputTrace', label: 'Input trace', aspect: 3, size: 0.18,
    description: 'The last 5 seconds of throttle, brake and steering',
    slots: [THROTTLE, BRAKE, { ...STEERING, optional: true }],
  },
  {
    kind: 'steering', label: 'Steering wheel', aspect: 1, size: 0.26,
    description: 'A wheel that turns with the steering angle',
    slots: [STEERING],
  },
  {
    kind: 'gear', label: 'Gear', aspect: 0.8, size: 0.2,
    description: 'The current gear as a big digit',
    slots: [{ key: 'gear', label: 'Gear', roles: ['gear'], pattern: /gear$/ }],
  },
  {
    kind: 'trackMap', label: 'Track map', aspect: 1, size: 0.34,
    description: 'The track from GPS, colored by speed, with a dot where the car is',
    slots: [],
  },
  {
    kind: 'lapTimer', label: 'Lap timer', aspect: 2.4, size: 0.16,
    description: 'Lap number, running lap time, last and best lap',
    slots: [],
  },
  {
    kind: 'delta', label: 'Delta to best lap', aspect: 3.2, size: 0.12,
    description: 'Seconds ahead (green) or behind (red) the fastest lap at this point on track',
    slots: [SPEED],
  },
  {
    kind: 'sectors', label: 'Sector times', aspect: 3.2, size: 0.12,
    description: 'Each lap split into three equal-distance sectors, compared with the fastest lap',
    slots: [SPEED],
  },
  {
    kind: 'power', label: 'Power', aspect: 3.2, size: 0.12,
    description: 'Battery power in kW: drive to the right, regen to the left',
    slots: [
      { key: 'voltage', label: 'Pack voltage', roles: ['pack_voltage'], pattern: /packvolt/ },
      { key: 'current', label: 'Pack current', roles: ['pack_current'], pattern: /packcurr/ },
    ],
  },
];

const KIND_DEFS = new Map(OVERLAY_ITEM_KINDS.map((def) => [def.kind, def]));

export function itemKindDef(kind: OverlayItemKind): OverlayItemKindDef {
  const def = KIND_DEFS.get(kind);
  if (!def) throw new Error(`Unknown overlay item kind "${kind}"`);
  return def;
}

export function normalizeChannelName(name: string): string {
  return name.toLowerCase().replace(/[\s_-]+/g, '');
}

/**
 * The channel a slot draws from: the user's pick when the log has it, else the
 * best channel for the slot's roles, else the first name the pattern matches.
 * Empty when nothing fits.
 */
export function resolveSlot(slot: ItemSlot, chosen: string | undefined, channels: SourceChannel[]): string {
  const withData = channels.filter((c) => c.hasData);
  if (chosen && withData.some((c) => c.name === chosen)) return chosen;
  for (const role of slot.roles ?? []) {
    const matches = withData.filter((c) => c.role === role);
    if (matches.length) {
      return matches.reduce((a, b) => ((b.roleRank ?? 10) < (a.roleRank ?? 10) ? b : a)).name;
    }
  }
  if (!slot.pattern) return '';
  const byName = [...withData].sort((a, b) => a.name.localeCompare(b.name));
  return byName.find((c) => slot.pattern!.test(normalizeChannelName(c.name)))?.name ?? '';
}

export function resolveItemChannels(item: OverlayItem, channels: SourceChannel[]): Record<string, string> {
  const def = itemKindDef(item.kind);
  return Object.fromEntries(def.slots.map((slot) => [slot.key, resolveSlot(slot, item.channels[slot.key], channels)]));
}

export function sanitizeOverlayItem(raw: unknown): OverlayItem | null {
  if (!raw || typeof raw !== 'object') return null;
  const { id, kind, channels } = raw as Record<string, unknown>;
  if (typeof id !== 'string' || !id || !KIND_DEFS.has(kind as OverlayItemKind)) return null;
  const cleanChannels: Record<string, string> = {};
  if (channels && typeof channels === 'object') {
    for (const [slot, name] of Object.entries(channels)) {
      if (typeof name === 'string') cleanChannels[slot] = name;
    }
  }
  return { id, kind: kind as OverlayItemKind, channels: cleanChannels };
}

export function newOverlayItem(kind: OverlayItemKind): OverlayItem {
  const random = typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return { id: `item-${random}`, kind, channels: {} };
}
