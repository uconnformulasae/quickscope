/**
 * Saved overlay setups: how channels show, which items are added and where
 * everything sits. Built-in presets only add items, so they work on any log.
 */
import { sanitizeWidgetLayout, type OverlayLayouts } from './overlayLayout';
import { newOverlayItem, sanitizeOverlayItem, type OverlayItem, type OverlayItemKind } from './overlayItems';
import { sanitizeOverlaySetting, type OverlaySettings } from './overlaySettings';

export interface OverlayPreset {
  name: string;
  settings: OverlaySettings;
  items: OverlayItem[];
  layouts: OverlayLayouts;
}

export const BUILT_IN_PRESETS: { name: string; description: string; kinds: OverlayItemKind[] }[] = [
  {
    name: 'Driver coaching',
    description: 'Lap timer, delta, G-G, pedals and track map',
    kinds: ['lapTimer', 'delta', 'gg', 'pedals', 'trackMap'],
  },
  {
    name: 'Engineering',
    description: 'G-G, input trace, steering, gear and power',
    kinds: ['gg', 'inputTrace', 'steering', 'gear', 'power'],
  },
];

export function builtInItems(kinds: OverlayItemKind[]): OverlayItem[] {
  return kinds.map(newOverlayItem);
}

export function snapshotPreset(name: string, settings: OverlaySettings, items: OverlayItem[], layouts: OverlayLayouts): OverlayPreset {
  return { name, settings: { ...settings }, items: items.map((item) => ({ ...item, channels: { ...item.channels } })), layouts: { ...layouts } };
}

export function sanitizePreset(raw: unknown): OverlayPreset | null {
  if (!raw || typeof raw !== 'object') return null;
  const { name, settings, items, layouts } = raw as Record<string, unknown>;
  if (typeof name !== 'string' || !name.trim()) return null;
  const cleanSettings: OverlaySettings = {};
  if (settings && typeof settings === 'object') {
    for (const [key, value] of Object.entries(settings)) cleanSettings[key] = sanitizeOverlaySetting(value);
  }
  const cleanItems = Array.isArray(items) ? items.map(sanitizeOverlayItem).filter((i): i is OverlayItem => i != null) : [];
  const cleanLayouts: OverlayLayouts = {};
  if (layouts && typeof layouts === 'object') {
    for (const [key, value] of Object.entries(layouts)) {
      const layout = sanitizeWidgetLayout(value);
      if (layout) cleanLayouts[key] = layout;
    }
  }
  return { name: name.trim(), settings: cleanSettings, items: cleanItems, layouts: cleanLayouts };
}
