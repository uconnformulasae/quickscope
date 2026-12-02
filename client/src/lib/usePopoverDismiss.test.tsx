// @vitest-environment jsdom
import '../test/dom-setup';
import { fireEvent, render, screen } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { usePopoverDismiss } from './usePopoverDismiss';

function Popover({ onClose }: { onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  usePopoverDismiss(ref, onClose);
  return <div ref={ref}><button>inside</button></div>;
}

describe('usePopoverDismiss', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('closes on Escape and on a press outside, not on a press inside', () => {
    const onClose = vi.fn();
    render(<><Popover onClose={onClose} /><button>outside</button></>);
    vi.runAllTimers();
    fireEvent.mouseDown(screen.getByText('inside'));
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.mouseDown(screen.getByText('outside'));
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it('ignores a press in the same tick as opening', () => {
    const onClose = vi.fn();
    render(<><Popover onClose={onClose} /><button>outside</button></>);
    fireEvent.mouseDown(screen.getByText('outside'));
    expect(onClose).not.toHaveBeenCalled();
  });

  it('stops listening once unmounted', () => {
    const onClose = vi.fn();
    const { unmount } = render(<Popover onClose={onClose} />);
    vi.runAllTimers();
    unmount();
    fireEvent.mouseDown(document.body);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
  });
});
