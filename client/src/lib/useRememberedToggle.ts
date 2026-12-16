import { useCallback, useState } from 'react';

function read(storageKey: string, defaultOn: boolean): boolean {
  try {
    const saved = localStorage.getItem(storageKey);
    return saved == null ? defaultOn : saved === 'on';
  } catch {
    return defaultOn;
  }
}

/** An on/off choice kept in localStorage across reloads. */
export function useRememberedToggle(storageKey: string, defaultOn: boolean): [boolean, (on: boolean) => void] {
  const [isOn, setIsOn] = useState<boolean>(() => read(storageKey, defaultOn));
  const set = useCallback((on: boolean) => {
    setIsOn(on);
    try {
      localStorage.setItem(storageKey, on ? 'on' : 'off');
    } catch {
      // private mode / quota — the choice just won't persist
    }
  }, [storageKey]);
  return [isOn, set];
}
