import { useCallback, useState } from 'react';
import { newOverlayItem, sanitizeOverlayItem, type OverlayItem, type OverlayItemKind } from './overlayItems';
import { readStoredRecord, writeStoredRecord } from './storedJson';

const STORAGE_KEY = 'quickscope-overlay-items';

function save(items: OverlayItem[]): OverlayItem[] {
  writeStoredRecord(STORAGE_KEY, Object.fromEntries(items.map((item) => [item.id, item])));
  return items;
}

/** Items added to the overlay, kept across logs and reloads in the order they were added. */
export function useOverlayItems() {
  const [items, setItems] = useState<OverlayItem[]>(
    () => Object.values(readStoredRecord(STORAGE_KEY, sanitizeOverlayItem)),
  );

  const addItem = useCallback((kind: OverlayItemKind) => {
    setItems((prev) => save([...prev, newOverlayItem(kind)]));
  }, []);

  const removeItem = useCallback((id: string) => {
    setItems((prev) => save(prev.filter((item) => item.id !== id)));
  }, []);

  /** Point a slot at a channel; blank goes back to picking automatically. */
  const setItemChannel = useCallback((id: string, slot: string, channelName: string) => {
    setItems((prev) => save(prev.map((item) => {
      if (item.id !== id) return item;
      const channels = { ...item.channels };
      if (channelName) channels[slot] = channelName;
      else delete channels[slot];
      return { ...item, channels };
    })));
  }, []);

  const replaceAll = useCallback((next: OverlayItem[]) => {
    setItems(save(next));
  }, []);

  return { items, addItem, removeItem, setItemChannel, replaceAll };
}
