// @vitest-environment jsdom
import { useRef, useState } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { ResizeHandle } from './ResizeHandle';
import { RIGHT_SIDEBAR } from '../lib/useSidebarWidths';

function Row() {
  const panelRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState<number>(RIGHT_SIDEBAR.default);
  return (
    <div data-row>
      <div ref={panelRef} data-panel style={{ width }} />
      <div data-chart-area="true" />
      <ResizeHandle
        side="right"
        panelRef={panelRef}
        width={width}
        bounds={RIGHT_SIDEBAR}
        onCommit={setWidth}
        label="Resize analysis sidebar"
      />
    </div>
  );
}

describe('ResizeHandle', () => {
  it('lets a sidebar grow past the old fixed cap, up to the rest of the row', () => {
    render(<Row />);
    const row = document.querySelector('[data-row]') as HTMLElement;
    const panel = document.querySelector('[data-panel]') as HTMLElement;
    Object.defineProperty(row, 'clientWidth', { value: 1800 });
    Object.defineProperty(panel, 'clientWidth', { value: RIGHT_SIDEBAR.default });
    const handle = screen.getByRole('separator');
    // ArrowLeft grows the right sidebar by 16px. 50 steps pass the old 640 cap
    // and still fit inside the 1800px row.
    for (let step = 0; step < 50; step++) {
      fireEvent.keyDown(handle, { key: 'ArrowLeft' });
    }

    expect(Number.parseInt(panel.style.width, 10)).toBe(RIGHT_SIDEBAR.default + 50 * 16);
  });
});
