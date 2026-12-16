import { useRef, type CSSProperties, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react';
import { movedLayout, resizedLayout, type WidgetLayout } from '../lib/overlayLayout';

const KEY_STEP = 0.01;
const KEY_STEP_LARGE = 0.05;
const KEY_SCALE = 1.1;

interface OverlayWidgetProps {
  layout: WidgetLayout;
  /** In arrange mode the item can be dragged and resized; otherwise clicks pass through to the video. */
  isArranging: boolean;
  label: string;
  onCommit: (layout: WidgetLayout) => void;
  children: ReactNode;
}

interface Box {
  width: number;
  height: number;
}

function videoBox(el: HTMLElement): Box | null {
  const rect = el.parentElement?.getBoundingClientRect();
  return rect && rect.width > 0 && rect.height > 0 ? { width: rect.width, height: rect.height } : null;
}

/** Item size as fractions of the video area. */
function ownSize(el: HTMLElement, box: Box): Box {
  const rect = el.getBoundingClientRect();
  return { width: rect.width / box.width, height: rect.height / box.height };
}

function applyLayout(el: HTMLElement, layout: WidgetLayout): void {
  el.style.left = `${layout.x * 100}%`;
  el.style.top = `${layout.y * 100}%`;
  el.style.setProperty('--overlay-size', String(layout.size));
}

/**
 * One overlay item placed on the video. Children size themselves from the
 * `--overlay-size` CSS variable (a fraction of the video height).
 */
export function OverlayWidget({ layout, isArranging, label, onCommit, children }: OverlayWidgetProps) {
  const ref = useRef<HTMLDivElement>(null);

  // Drags write the element's style directly and save once on release.
  const startDrag = (e: PointerEvent<HTMLElement>, mode: 'move' | 'resize') => {
    const el = ref.current;
    const box = el && videoBox(el);
    if (!el || !box || e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const size = ownSize(el, box);
    const startX = e.clientX;
    const startY = e.clientY;
    const startHeightPx = size.height * box.height;
    let next = layout;
    const target = e.currentTarget;
    target.setPointerCapture?.(e.pointerId);

    const onMove = (ev: globalThis.PointerEvent) => {
      const dx = (ev.clientX - startX) / box.width;
      const dy = (ev.clientY - startY) / box.height;
      next = mode === 'move'
        ? movedLayout(layout, dx, dy, size.width, size.height)
        : resizedLayout(layout, Math.max(1, startHeightPx + ev.clientY - startY) / Math.max(1, startHeightPx));
      applyLayout(el, next);
    };
    const onUp = () => {
      target.removeEventListener('pointermove', onMove);
      target.removeEventListener('pointerup', onUp);
      target.removeEventListener('pointercancel', onUp);
      if (next !== layout) onCommit(next);
    };
    target.addEventListener('pointermove', onMove);
    target.addEventListener('pointerup', onUp);
    target.addEventListener('pointercancel', onUp);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const el = ref.current;
    const box = el && videoBox(el);
    if (!el || !box) return;
    const step = e.shiftKey ? KEY_STEP_LARGE : KEY_STEP;
    const size = ownSize(el, box);
    const moves: Record<string, [number, number]> = {
      ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step],
    };
    let next: WidgetLayout | null = null;
    if (moves[e.key]) next = movedLayout(layout, moves[e.key][0], moves[e.key][1], size.width, size.height);
    else if (e.key === '+' || e.key === '=') next = resizedLayout(layout, KEY_SCALE);
    else if (e.key === '-') next = resizedLayout(layout, 1 / KEY_SCALE);
    if (!next) return;
    e.preventDefault();
    onCommit(next);
  };

  const style = {
    left: `${layout.x * 100}%`,
    top: `${layout.y * 100}%`,
    '--overlay-size': layout.size,
  } as CSSProperties;

  if (!isArranging) {
    return <div ref={ref} className="absolute" style={style}>{children}</div>;
  }

  return (
    <div
      ref={ref}
      role="group"
      tabIndex={0}
      aria-label={`Move ${label}. Arrow keys move, plus and minus resize.`}
      title="Drag to move. Drag the corner to resize."
      className="absolute pointer-events-auto cursor-move touch-none rounded outline-dashed outline-1 outline-white/80 focus-visible:outline-2 focus-visible:outline-primary"
      style={style}
      onPointerDown={(e) => startDrag(e, 'move')}
      onKeyDown={onKeyDown}
    >
      {children}
      <div
        aria-hidden
        data-testid="overlay-resize-handle"
        className="absolute -bottom-1.5 -right-1.5 h-3 w-3 rounded-sm border border-black/40 bg-white cursor-nwse-resize"
        onPointerDown={(e) => startDrag(e, 'resize')}
      />
    </div>
  );
}
