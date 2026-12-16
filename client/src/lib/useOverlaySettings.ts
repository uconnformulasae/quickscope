import { useCallback, useState } from 'react';
import {
  DEFAULT_OVERLAY_SETTING, isDefaultSetting, sanitizeOverlaySetting, settingFor,
  type OverlayChannelSetting, type OverlaySettings,
} from './overlaySettings';
import { readStoredRecord, writeStoredRecord } from './storedJson';

const STORAGE_KEY = 'quickscope-overlay-settings';

/** Defaults are not stored, so changing a default later reaches untouched channels. */
function withSetting(settings: OverlaySettings, sourceName: string, next: OverlayChannelSetting): OverlaySettings {
  const updated = { ...settings };
  if (isDefaultSetting(next)) delete updated[sourceName];
  else updated[sourceName] = next;
  writeStoredRecord(STORAGE_KEY, updated);
  return updated;
}

/** Overlay setup per channel name, remembered across logs and reloads. */
export function useOverlaySettings() {
  const [settings, setSettings] = useState<OverlaySettings>(() => readStoredRecord(STORAGE_KEY, sanitizeOverlaySetting));

  const update = useCallback((sourceName: string, patch: Partial<OverlayChannelSetting>) => {
    setSettings((prev) => withSetting(prev, sourceName, { ...settingFor(prev, sourceName), ...patch }));
  }, []);

  const reset = useCallback((sourceName: string) => {
    setSettings((prev) => withSetting(prev, sourceName, DEFAULT_OVERLAY_SETTING));
  }, []);

  /** Replace every setting at once (loading a saved layout). */
  const replaceAll = useCallback((next: OverlaySettings) => {
    writeStoredRecord(STORAGE_KEY, next);
    setSettings(next);
  }, []);

  return { settings, update, reset, replaceAll };
}
