// @vitest-environment jsdom
import { fireEvent, render, screen } from '@testing-library/react';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { OverlayWidget } from './OverlayWidget';
import type { WidgetLayout } from '../lib/overlayLayout';

// jsdom has no PointerEvent, so pointer events would arrive without coordinates.
beforeAll(() => {
  if (typeof window.PointerEvent === 'function') return;
  class TestPointerEvent extends MouseEvent {
    pointerId: number;
    constructor(type: string, init: PointerEventInit = {}) {
      super(type, init);
      this.pointerId = init.pointerId ?? 0;
    }
  }
  window.PointerEvent = TestPointerEvent as unknown as typeof PointerEvent;
});

const VIDEO = { width: 1000, height: 500 };
const ITEM = { width: 100, height: 50 };

function rect(width: number, height: number): DOMRect {
  return { x: 0, y: 0, left: 0, top: 0, right: width, bottom: height, width, height, toJSON: () => ({}) } as DOMRect;
}

function renderWidget(isArranging: boolean, layout: WidgetLayout = { x: 0.1, y: 0.1, size: 0.1 }) {
  const onCommit = vi.fn();
  render(
    <div data-testid="video-box">
      <OverlayWidget layout={layout} isArranging={isArranging} label="RPM" onCommit={onCommit}>
        <span>RPM 9000</span>
      </OverlayWidget>
    </div>,
  );
  screen.getByTestId('video-box').getBoundingClientRect = () => rect(VIDEO.width, VIDEO.height);
  const item = screen.getByText('RPM 9000').parentElement as HTMLElement;
  item.getBoundingClientRect = () => rect(ITEM.width, ITEM.height);
  return { item, onCommit };
}

describe('OverlayWidget', () => {
  it('places the item by its fractions of the video', () => {
    const { item } = renderWidget(false, { x: 0.25, y: 0.5, size: 0.2 });
    expect(item.style.left).toBe('25%');
    expect(item.style.top).toBe('50%');
    expect(item.style.getPropertyValue('--overlay-size')).toBe('0.2');
  });

  it('cannot be grabbed outside arrange mode, so clicks reach the video', () => {
    renderWidget(false);
    expect(screen.queryByRole('group')).toBeNull();
    expect(screen.queryByTestId('overlay-resize-handle')).toBeNull();
  });

  it('moves with a drag and saves the spot on release', () => {
    const { item, onCommit } = renderWidget(true);
    fireEvent.pointerDown(item, { button: 0, clientX: 100, clientY: 100, pointerId: 1 });
    fireEvent.pointerMove(item, { clientX: 300, clientY: 150, pointerId: 1 });

    expect(parseFloat(item.style.left)).toBeCloseTo(30);
    expect(onCommit).not.toHaveBeenCalled();

    fireEvent.pointerUp(item, { pointerId: 1 });
    const saved = onCommit.mock.calls[0][0];
    expect(saved.x).toBeCloseTo(0.3);
    expect(saved.y).toBeCloseTo(0.2);
    expect(saved.size).toBe(0.1);
  });

  it('resizes from the corner handle in proportion to the drag', () => {
    const { onCommit } = renderWidget(true);
    const handle = screen.getByTestId('overlay-resize-handle');
    fireEvent.pointerDown(handle, { button: 0, clientX: 0, clientY: 0, pointerId: 1 });
    // The item is 50 px tall; dragging down 50 px doubles it.
    fireEvent.pointerMove(handle, { clientX: 0, clientY: 50, pointerId: 1 });
    fireEvent.pointerUp(handle, { pointerId: 1 });

    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCommit.mock.calls[0][0].size).toBeCloseTo(0.2);
    expect(onCommit.mock.calls[0][0]).toMatchObject({ x: 0.1, y: 0.1 });
  });

  it('does not save a click that never moved', () => {
    const { item, onCommit } = renderWidget(true);
    fireEvent.pointerDown(item, { button: 0, clientX: 100, clientY: 100, pointerId: 1 });
    fireEvent.pointerUp(item, { pointerId: 1 });
    expect(onCommit).not.toHaveBeenCalled();
  });

  it('moves with the arrow keys and resizes with plus and minus', () => {
    const { onCommit } = renderWidget(true);
    const group = screen.getByRole('group');

    fireEvent.keyDown(group, { key: 'ArrowRight' });
    expect(onCommit.mock.lastCall?.[0].x).toBeCloseTo(0.11);

    fireEvent.keyDown(group, { key: 'ArrowDown', shiftKey: true });
    expect(onCommit.mock.lastCall?.[0].y).toBeCloseTo(0.15);

    fireEvent.keyDown(group, { key: '+' });
    expect(onCommit.mock.lastCall?.[0].size).toBeCloseTo(0.11);
  });
});
