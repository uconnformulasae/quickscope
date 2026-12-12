// @vitest-environment jsdom
import { act, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createRef } from 'react';
import { HeightResizeHandle } from './HeightResizeHandle';
import { VIDEO_HEIGHT, useVideoHeight } from '../lib/useVideoHeight';

const BOUNDS = { default: 224, min: 120, max: 900 };

function renderHandle(height: number, maxForLayout?: () => number) {
  const targetRef = createRef<HTMLDivElement>();
  const onCommit = vi.fn();
  render(
    <div>
      <div ref={targetRef} />
      <HeightResizeHandle
        targetRef={targetRef}
        height={height}
        bounds={BOUNDS}
        maxForLayout={maxForLayout}
        onCommit={onCommit}
        label="Resize video"
      />
    </div>,
  );
  return { targetRef, onCommit, handle: screen.getByRole('separator', { name: 'Resize video' }) };
}

describe('HeightResizeHandle', () => {
  it('grows and shrinks with the arrow keys', () => {
    const { handle, onCommit, targetRef } = renderHandle(300);
    fireEvent.keyDown(handle, { key: 'ArrowDown' });
    expect(onCommit).toHaveBeenLastCalledWith(316);
    expect(targetRef.current!.style.height).toBe('316px');
    fireEvent.keyDown(handle, { key: 'ArrowUp' });
    expect(onCommit).toHaveBeenLastCalledWith(284);
  });

  it('never makes the video taller than the layout allows', () => {
    const { handle, onCommit } = renderHandle(400, () => 410);
    fireEvent.keyDown(handle, { key: 'ArrowDown' });
    expect(onCommit).toHaveBeenLastCalledWith(410);
  });

  it('never goes below the minimum height', () => {
    const { handle, onCommit } = renderHandle(125);
    fireEvent.keyDown(handle, { key: 'ArrowUp' });
    expect(onCommit).toHaveBeenLastCalledWith(BOUNDS.min);
  });

  it('resets to the default height on double-click', () => {
    const { handle, onCommit } = renderHandle(600);
    fireEvent.doubleClick(handle);
    expect(onCommit).toHaveBeenLastCalledWith(BOUNDS.default);
  });
});

describe('useVideoHeight', () => {
  beforeEach(() => localStorage.clear());

  it('starts at the default and remembers a resize', () => {
    const { result } = renderHook(() => useVideoHeight());
    expect(result.current.height).toBe(VIDEO_HEIGHT.default);
    act(() => result.current.commitHeight(400));
    expect(result.current.height).toBe(400);
    expect(renderHook(() => useVideoHeight()).result.current.height).toBe(400);
  });

  it('ignores a saved height that is not a number', () => {
    localStorage.setItem('quickscope-video-height', 'tall');
    expect(renderHook(() => useVideoHeight()).result.current.height).toBe(VIDEO_HEIGHT.default);
  });
});
