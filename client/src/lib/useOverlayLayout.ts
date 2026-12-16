import { useCallback, useState } from 'react';
import { sanitizeWidgetLayout, type OverlayLayouts, type WidgetLayout } from './overlayLayout';
import { readStoredRecord, writeStoredRecord } from './storedJson';

const STORAGE_KEY = 'quickscope-overlay-layout';

/** Where overlay items were dragged to, by item key. Items never moved keep their default spot. */
export function useOverlayLayout() {
  const [layouts, setLayouts] = useState<OverlayLayouts>(() => readStoredRecord(STORAGE_KEY, sanitizeWidgetLayout));

  const setLayout = useCallback((key: string, layout: WidgetLayout) => {
    setLayouts((prev) => {
      const updated = { ...prev, [key]: layout };
      writeStoredRecord(STORAGE_KEY, updated);
      return updated;
    });
  }, []);

  const resetLayouts = useCallback(() => {
    writeStoredRecord(STORAGE_KEY, {});
    setLayouts({});
  }, []);

  /** Replace every position at once (loading a saved layout). */
  const replaceAll = useCallback((next: OverlayLayouts) => {
    writeStoredRecord(STORAGE_KEY, next);
    setLayouts(next);
  }, []);

  return { layouts, setLayout, resetLayouts, replaceAll };
}
