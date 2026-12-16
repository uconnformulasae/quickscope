// @vitest-environment jsdom
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { GraphsCollapseBar } from './GraphsCollapseBar';

describe('GraphsCollapseBar', () => {
  it('reports the graphs as shown and hides them on click', () => {
    const onToggle = vi.fn();
    render(<GraphsCollapseBar isCollapsed={false} label="Graphs" onToggle={onToggle} />);

    const button = screen.getByRole('button', { name: 'Graphs' });
    expect(button.getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(button);

    expect(onToggle).toHaveBeenCalledOnce();
  });

  it('says the video has the full view while the graphs are hidden', () => {
    render(<GraphsCollapseBar isCollapsed label="Table" onToggle={() => {}} />);

    expect(screen.getByRole('button', { name: 'Table' }).getAttribute('aria-expanded')).toBe('false');
    expect(screen.getByText(/video uses the full view/)).toBeTruthy();
  });
});
