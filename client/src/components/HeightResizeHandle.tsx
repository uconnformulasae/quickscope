import { useCallback, useRef } from 'react';
import { clampWidth } from '../lib/useSidebarWidths';

interface HeightResizeHandleProps {
  /** The element whose height is dragged. It sits directly above the handle. */
  targetRef: React.RefObject<HTMLElement | null>;
  height: number;
  bounds: { default: number; min: number; max: number };
  /** Largest height that still fits; read at drag start and on each key press. */
  maxForLayout?: () => number;
  onCommit: (height: number) => void;
  label: string;
}

const KEYBOARD_STEP = 16;

/** Horizontal divider under a panel. Same rules as ResizeHandle: the drag
 *  writes style.height directly and React state is set once, on pointer-up. */
export function HeightResizeHandle({
  targetRef, height, bounds, maxForLayout, onCommit, label,
}: HeightResizeHandleProps) {
  const dragRef = useRef<{ startY: number; startHeight: number; current: number; max: number } | null>(null);

  const currentMax = useCallback(
    () => Math.max(bounds.min, Math.min(bounds.max, maxForLayout ? maxForLayout() : bounds.max)),
    [bounds.min, bounds.max, maxForLayout],
  );

  const apply = useCallback((next: number, max: number) => {
    const clamped = clampWidth(next, { min: bounds.min, max });
    if (targetRef.current) targetRef.current.style.height = `${clamped}px`;
    return clamped;
  }, [targetRef, bounds.min]);

  const handlePointerDown = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    const target = targetRef.current;
    if (!target) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    const start = target.getBoundingClientRect().height;
    dragRef.current = { startY: e.clientY, startHeight: start, current: start, max: currentMax() };
    document.body.style.cursor = 'row-resize';
    document.body.style.userSelect = 'none';
  }, [targetRef, currentMax]);

  const handlePointerMove = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag) return;
    drag.current = apply(drag.startHeight + (e.clientY - drag.startY), drag.max);
  }, [apply]);

  const endDrag = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag) return;
    dragRef.current = null;
    e.currentTarget.releasePointerCapture(e.pointerId);
    document.body.style.cursor = '';
    document.body.style.userSelect = '';
    onCommit(drag.current);
  }, [onCommit]);

  const handleDoubleClick = useCallback(() => {
    onCommit(apply(bounds.default, currentMax()));
  }, [apply, bounds.default, currentMax, onCommit]);

  const handleKeyDown = useCallback((e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    const step = e.key === 'ArrowDown' ? KEYBOARD_STEP : -KEYBOARD_STEP;
    onCommit(apply(height + step, currentMax()));
  }, [apply, height, currentMax, onCommit]);

  return (
    <div
      role="separator"
      aria-orientation="horizontal"
      aria-label={label}
      aria-valuenow={height}
      aria-valuemin={bounds.min}
      aria-valuemax={bounds.max}
      tabIndex={0}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onDoubleClick={handleDoubleClick}
      onKeyDown={handleKeyDown}
      title="Drag to resize · double-click to reset"
      className="group relative h-1 w-full flex-shrink-0 cursor-row-resize rounded bg-border/60 hover:bg-primary/60 focus:bg-primary/60 focus:outline-none transition-colors"
    >
      {/* Widen the grab target without thickening the visible line. */}
      <div className="absolute inset-x-0 -top-1 -bottom-1" />
    </div>
  );
}
