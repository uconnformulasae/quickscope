import { useEffect, type RefObject } from 'react';

/** Calls `onClose` on Escape or a mouse press outside `ref` while mounted. The
 *  press listener starts a tick late so the press that opened the popover
 *  doesn't close it. */
export function usePopoverDismiss(ref: RefObject<HTMLElement>, onClose: () => void) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    const onDown = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) onClose(); };
    window.addEventListener('keydown', onKey);
    const t = setTimeout(() => window.addEventListener('mousedown', onDown), 0);
    return () => { clearTimeout(t); window.removeEventListener('keydown', onKey); window.removeEventListener('mousedown', onDown); };
  }, [ref, onClose]);
}
