import { useCallback, useState } from 'react';
import { builtInItems, sanitizePreset, snapshotPreset, type OverlayPreset } from './overlayPresets';
import type { OverlayItemKind } from './overlayItems';
import { itemWidgetKey } from './overlayLayout';
import { readStoredRecord, writeStoredRecord } from './storedJson';
import { useOverlayItems } from './useOverlayItems';
import { useOverlayLayout } from './useOverlayLayout';
import { useOverlaySettings } from './useOverlaySettings';

const PRESETS_KEY = 'quickscope-overlay-presets';

/** Saved overlay setups by name. */
function useOverlayPresets() {
  const [presets, setPresets] = useState<Record<string, OverlayPreset>>(() => readStoredRecord(PRESETS_KEY, sanitizePreset));

  const save = useCallback((preset: OverlayPreset) => {
    setPresets((prev) => {
      const next = { ...prev, [preset.name]: preset };
      writeStoredRecord(PRESETS_KEY, next);
      return next;
    });
  }, []);

  const remove = useCallback((name: string) => {
    setPresets((prev) => {
      const next = { ...prev };
      delete next[name];
      writeStoredRecord(PRESETS_KEY, next);
      return next;
    });
  }, []);

  return { presets, save, remove };
}

/** All of the overlay's remembered setup: channel styles, added items, positions and saved presets. */
export function useVideoOverlay() {
  const settings = useOverlaySettings();
  const layout = useOverlayLayout();
  const items = useOverlayItems();
  const presetStore = useOverlayPresets();

  const savePreset = (name: string) => {
    const trimmed = name.trim();
    if (!trimmed) return;
    presetStore.save(snapshotPreset(trimmed, settings.settings, items.items, layout.layouts));
  };

  const applyPreset = (preset: OverlayPreset) => {
    settings.replaceAll(preset.settings);
    items.replaceAll(preset.items);
    layout.replaceAll(preset.layouts);
  };

  /** Swaps the added items for a built-in set. Channel styles stay as they are. */
  const applyBuiltIn = (kinds: OverlayItemKind[]) => {
    const itemKeys = new Set(items.items.map((item) => itemWidgetKey(item.id)));
    items.replaceAll(builtInItems(kinds));
    layout.replaceAll(Object.fromEntries(Object.entries(layout.layouts).filter(([key]) => !itemKeys.has(key))));
  };

  return {
    settings,
    layout,
    items,
    presets: { saved: presetStore.presets, save: savePreset, apply: applyPreset, applyBuiltIn, remove: presetStore.remove },
  };
}

export type VideoOverlay = ReturnType<typeof useVideoOverlay>;
