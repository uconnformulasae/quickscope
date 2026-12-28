// @vitest-environment jsdom
import '../test/dom-setup';
import { fakeLayout, sessionWithChannels, ramp } from '../test/fixtures';
import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { TelemetryChart } from './TelemetryChart';
import { PreferencesProvider } from '../lib/usePreferences';

const session = sessionWithChannels({
  1: { name: 'A', samples: ramp(1001) },
  2: { name: 'B', samples: ramp(1001) },
  3: { name: 'C', samples: ramp(1001) },
  4: { name: 'D', samples: ramp(1001) },
}); // 10 s long
const active = [1, 2, 3, 4].map(channelId => ({ channelId, color: '#f00' }));

function renderChart(props: Partial<Parameters<typeof TelemetryChart>[0]> = {}) {
  return render(
    <TelemetryChart session={session} activeChannels={active} viewRange={null} onViewRangeChange={() => {}} {...props} />,
  );
}

function wheel(canvas: HTMLElement, init: WheelEventInit) {
  const e = new WheelEvent('wheel', { bubbles: true, cancelable: true, clientX: 500, deltaY: -100, ...init });
  canvas.dispatchEvent(e);
  return e;
}

describe('TelemetryChart wheel', () => {
  it('zooms on a plain wheel even when the strips overflow', () => {
    fakeLayout({ width: 1000, height: 300, scrollHeight: 800 }); // 4 strips don't fit
    renderChart();
    expect(wheel(screen.getByTestId('telemetry-canvas'), {}).defaultPrevented).toBe(true);
  });

  it('zooms on a plain wheel when everything fits', () => {
    fakeLayout({ width: 1000, height: 900 });
    renderChart();
    expect(wheel(screen.getByTestId('telemetry-canvas'), {}).defaultPrevented).toBe(true);
  });
});

describe('TelemetryChart cursor', () => {
  it('publishes a click-placed cursor immediately and keeps it after the mouse leaves', () => {
    fakeLayout({ width: 1000, height: 900 });
    const onCursorTimeChange = vi.fn();
    renderChart({ onCursorTimeChange });
    const canvas = screen.getByTestId('telemetry-canvas');

    fireEvent.mouseDown(canvas, { button: 0, clientX: 500 });
    fireEvent.mouseUp(canvas, { button: 0, clientX: 500 });
    const placed = onCursorTimeChange.mock.lastCall?.[0];
    expect(typeof placed).toBe('number');
    expect(placed).toBeGreaterThan(0);
    expect(placed).toBeLessThan(10);

    fireEvent.mouseLeave(canvas);
    expect(onCursorTimeChange).toHaveBeenLastCalledWith(placed); // not null
  });

  it('clears a hover-only cursor when the mouse leaves', () => {
    fakeLayout({ width: 1000, height: 900 });
    const onCursorTimeChange = vi.fn();
    renderChart({ onCursorTimeChange });
    const canvas = screen.getByTestId('telemetry-canvas');
    fireEvent.mouseMove(canvas, { clientX: 300 });
    fireEvent.mouseLeave(canvas);
    expect(onCursorTimeChange).toHaveBeenLastCalledWith(null);
  });

  it('clears a click-placed cursor on Reset zoom, and it stays gone after the mouse leaves', () => {
    fakeLayout({ width: 1000, height: 900 });
    const onCursorTimeChange = vi.fn();
    renderChart({ onCursorTimeChange, viewRange: { startMs: 1000, endMs: 5000 } });
    const canvas = screen.getByTestId('telemetry-canvas');
    fireEvent.mouseDown(canvas, { button: 0, clientX: 500 });
    fireEvent.mouseUp(canvas, { button: 0, clientX: 500 });
    expect(canvas.dataset.cursorA).toBeDefined();

    fireEvent.click(screen.getByTestId('reset-zoom'));
    expect(canvas.dataset.cursorA).toBeUndefined();
    expect(onCursorTimeChange).toHaveBeenLastCalledWith(null);
    fireEvent.mouseLeave(canvas);
    expect(onCursorTimeChange).toHaveBeenLastCalledWith(null);
  });
});

describe('TelemetryChart drawing', () => {
  it('stops scheduling animation frames once a static chart is drawn', () => {
    fakeLayout({ width: 1000, height: 900 });
    const frames: FrameRequestCallback[] = [];
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation(cb => { frames.push(cb); return frames.length; });
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});
    renderChart();

    // Run whatever is queued; a static chart must go idle instead of looping.
    for (let i = 0; i < 10 && frames.length; i++) {
      const pending = frames.splice(0);
      act(() => pending.forEach(cb => cb(performance.now())));
    }
    expect(frames).toHaveLength(0);
  });
});

describe('TelemetryChart hover redraws', () => {
  /** A 2D context that tallies the calls made on it. */
  function countingContext(counts: Record<string, number>) {
    const props: Record<string, unknown> = {};
    return new Proxy(props, {
      get(t, name: string) {
        if (name === 'measureText') return (s: string) => ({ width: s.length * 6 });
        if (name in t) return t[name];
        return (...a: unknown[]) => { counts[name] = (counts[name] ?? 0) + 1; void a; };
      },
      set(t, name: string, v) { t[name] = v; return true; },
    }) as unknown as CanvasRenderingContext2D;
  }

  /** Render with a live canvas and a hand-cranked frame loop. */
  function setup() {
    const counts: Record<string, number> = {};
    const ctx = countingContext(counts);
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx as never);
    const frames: FrameRequestCallback[] = [];
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation(cb => { frames.push(cb); return frames.length; });
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});
    fakeLayout({ width: 1000, height: 900 });
    renderChart();
    const flush = () => {
      for (let i = 0; i < 20 && frames.length; i++) {
        const pending = frames.splice(0);
        act(() => pending.forEach(cb => cb(performance.now())));
      }
    };
    flush();
    return { counts, flush, canvas: screen.getByTestId('telemetry-canvas') };
  }

  it('draws the traces once and then blits them while the mouse moves', () => {
    const { counts, flush, canvas } = setup();

    // Two moves: the first proves the layer, the second reuses it.
    fireEvent.mouseMove(canvas, { clientX: 300 });
    flush();
    fireEvent.mouseMove(canvas, { clientX: 400 });
    flush();

    for (const k of Object.keys(counts)) delete counts[k];
    fireEvent.mouseMove(canvas, { clientX: 500 });
    flush();

    // The cursor line is still drawn, so the frame is not a no-op...
    expect(counts.stroke ?? 0).toBeGreaterThan(0);
    // ...but the only vertices are its own: 4 strips of 1000 samples would be
    // thousands. The traces arrive as a single blit instead.
    expect(counts.lineTo ?? 0).toBeLessThan(10);
    expect(counts.drawImage ?? 0).toBe(1);
  });

  it('redraws the traces when the zoom changes', () => {
    const { counts, flush, canvas } = setup();
    fireEvent.mouseMove(canvas, { clientX: 300 });
    flush();

    for (const k of Object.keys(counts)) delete counts[k];
    wheel(canvas, { clientX: 500, deltaY: -100 });
    flush();
    expect(counts.lineTo ?? 0).toBeGreaterThan(1000);
  });
});

describe('TelemetryChart delta cursor drag', () => {
  const at = (x: number) => ({ clientX: x, clientY: 50, button: 0 });
  // 10 s session, 1000 px wide: x → time = (x - LEFT_MARGIN) / plotW * 10
  function timeAt(x: number) { return ((x - 60) / (1000 - 60 - 12)) * 10; }

  it('drags cursor B without panning, and a press on a cursor does not re-place it', async () => {
    vi.useFakeTimers();
    fakeLayout({ width: 1000, height: 300 });
    const onViewRangeChange = vi.fn();
    renderChart({ onViewRangeChange });
    fireEvent.click(screen.getByTestId('delta-toggle'));
    const canvas = screen.getByTestId('telemetry-canvas');

    for (const x of [300, 600]) {
      fireEvent.mouseDown(canvas, at(x));
      fireEvent.mouseUp(canvas, at(x));
    }
    expect(Number(canvas.dataset.cursorB)).toBeCloseTo(timeAt(600), 2);

    fireEvent.mouseDown(canvas, at(600));
    fireEvent.mouseMove(canvas, at(700));
    fireEvent.mouseUp(canvas, at(700));
    expect(Number(canvas.dataset.cursorB)).toBeCloseTo(timeAt(700), 2);
    expect(Number(canvas.dataset.cursorA)).toBeCloseTo(timeAt(300), 2);

    fireEvent.mouseDown(canvas, at(702));
    fireEvent.mouseUp(canvas, at(702));
    expect(Number(canvas.dataset.cursorB)).toBeCloseTo(timeAt(700), 2);

    act(() => { vi.advanceTimersByTime(500); });
    expect(onViewRangeChange).not.toHaveBeenCalled();
    vi.useRealTimers();
  });
});

describe('TelemetryChart touch', () => {
  const touches = (x: number) => [{ clientX: x, clientY: 50 }];
  function timeAt(x: number) { return ((x - 60) / (1000 - 60 - 12)) * 10; }
  const tap = (canvas: HTMLElement, x: number) => {
    fireEvent.touchStart(canvas, { touches: touches(x) });
    fireEvent.touchEnd(canvas, { touches: [], changedTouches: touches(x) });
  };

  it('places cursor B with a tap in delta mode, as a click does', () => {
    fakeLayout({ width: 1000, height: 300 });
    renderChart();
    fireEvent.click(screen.getByTestId('delta-toggle'));
    const canvas = screen.getByTestId('telemetry-canvas');

    tap(canvas, 300);
    tap(canvas, 600);
    expect(Number(canvas.dataset.cursorA)).toBeCloseTo(timeAt(300), 2);
    expect(Number(canvas.dataset.cursorB)).toBeCloseTo(timeAt(600), 2);
  });
});

describe('TelemetryChart delta readout', () => {
  const at = (x: number) => ({ clientX: x, clientY: 50, button: 0 });
  const place = (canvas: HTMLElement, x: number) => {
    fireEvent.mouseDown(canvas, at(x));
    fireEvent.mouseUp(canvas, at(x));
  };

  it('docks under the chart once both cursors are placed, and follows a drag', () => {
    fakeLayout({ width: 1000, height: 900 });
    renderChart({ activeChannels: [{ channelId: 1, color: '#f00' }] });
    fireEvent.click(screen.getByTestId('delta-toggle'));
    const canvas = screen.getByTestId('telemetry-canvas');

    place(canvas, 300);
    expect(screen.queryByTestId('delta-readout')).toBeNull(); // only one cursor yet
    place(canvas, 600);

    const readout = screen.getByTestId('delta-readout');
    // Docked after the plot, not inside the canvas container.
    expect(canvas.parentElement!.contains(readout)).toBe(false);
    expect(readout.textContent).toMatch(/Δt\s*=\s*\d+\.\d{3}s/);
    const rows = readout.querySelectorAll('tbody tr');
    expect(rows).toHaveLength(1);
    expect(rows[0].querySelectorAll('td')).toHaveLength(4);

    const before = readout.textContent;
    fireEvent.mouseDown(canvas, at(600));
    fireEvent.mouseMove(canvas, at(800));
    fireEvent.mouseUp(canvas, at(800));
    expect(screen.getByTestId('delta-readout').textContent).not.toBe(before);
  });

  it('goes away when delta mode is turned off', () => {
    fakeLayout({ width: 1000, height: 900 });
    renderChart({ activeChannels: [{ channelId: 1, color: '#f00' }] });
    fireEvent.click(screen.getByTestId('delta-toggle'));
    const canvas = screen.getByTestId('telemetry-canvas');
    place(canvas, 300);
    place(canvas, 600);
    expect(screen.getByTestId('delta-readout')).toBeTruthy();
    fireEvent.click(screen.getByTestId('delta-toggle'));
    expect(screen.queryByTestId('delta-readout')).toBeNull();
  });
});

describe('TelemetryChart lap compare', () => {
  const lapSess = {
    ...sessionWithChannels({ 1: { name: 'A', samples: ramp(1001) } }), // 10 s
    lapMarkers: [
      { timestamp: 0, lapNumber: 1 },
      { timestamp: 4000, lapNumber: 2 },
      { timestamp: 7000, lapNumber: 3 },
    ],
  };

  it('shows a compare chip for 2+ selected laps and exits via its button', () => {
    fakeLayout({ width: 1000, height: 300 });
    const onClear = vi.fn();
    render(
      <TelemetryChart session={lapSess} activeChannels={[{ channelId: 1, color: '#f00' }]} viewRange={null}
        onViewRangeChange={() => {}} selectedLaps={[0, 1]} onClearLapSelection={onClear} />,
    );
    const chip = screen.getByTestId('lap-compare-chip');
    expect(chip.textContent).toContain('Lap 1');
    expect(chip.textContent).toContain('Lap 2');
    fireEvent.click(screen.getByRole('button', { name: 'Exit lap compare' }));
    expect(onClear).toHaveBeenCalled();
  });

  it('keeps compare zoom/pan inside the chart (no session view-range emits)', () => {
    vi.useFakeTimers();
    fakeLayout({ width: 1000, height: 300 });
    const onViewRangeChange = vi.fn();
    render(
      <TelemetryChart session={lapSess} activeChannels={[{ channelId: 1, color: '#f00' }]} viewRange={null}
        onViewRangeChange={onViewRangeChange} selectedLaps={[0, 1]} />,
    );
    const canvas = screen.getByTestId('telemetry-canvas');
    wheel(canvas, {});
    fireEvent.mouseDown(canvas, { clientX: 500, clientY: 50, button: 0 });
    fireEvent.mouseMove(canvas, { clientX: 400, clientY: 50 });
    fireEvent.mouseUp(canvas, { clientX: 400, clientY: 50 });
    act(() => { vi.advanceTimersByTime(500); });
    expect(onViewRangeChange).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  it('shows no chip for a single selected lap', () => {
    fakeLayout({ width: 1000, height: 300 });
    render(
      <TelemetryChart session={lapSess} activeChannels={[{ channelId: 1, color: '#f00' }]} viewRange={null}
        onViewRangeChange={() => {}} selectedLaps={[1]} />,
    );
    expect(screen.queryByTestId('lap-compare-chip')).toBeNull();
  });
});

describe('TelemetryChart unit menu', () => {
  function speedSession() {
    const s = sessionWithChannels({ 1: { name: 'Speed', samples: ramp(1001) }, 2: { name: 'RPM', samples: ramp(1001) } });
    s.channels.set(1, { ...s.channels.get(1)!, units: 'km/h' });
    s.channels.set(2, { ...s.channels.get(2)!, units: 'rpm' });
    return s;
  }
  const renderWithPrefs = (s = speedSession()) => render(
    <PreferencesProvider>
      <TelemetryChart session={s} activeChannels={[{ channelId: 1, color: '#f00' }, { channelId: 2, color: '#0f0' }]}
        viewRange={null} onViewRangeChange={() => {}} />
    </PreferencesProvider>,
  );

  it('opens unit options when the strip label/axis area is clicked, and applies the choice', () => {
    localStorage.clear();
    fakeLayout({ width: 1000, height: 400 });
    renderWithPrefs();
    const canvas = screen.getByTestId('telemetry-canvas');
    // Two strips of ~182 px each; click the first strip's label area (x < left margin).
    fireEvent.mouseDown(canvas, { clientX: 20, clientY: 60, button: 0 });
    const menu = screen.getByRole('menu', { name: /Speed units/ });
    fireEvent.click(within(menu).getByRole('menuitemradio', { name: 'mph' }));
    expect(JSON.parse(localStorage.getItem('quickscope-preferences')!).unitOverrides).toEqual({ Speed: 'mph' });
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('lists each unit once', () => {
    localStorage.clear();
    fakeLayout({ width: 1000, height: 400 });
    renderWithPrefs();
    fireEvent.mouseDown(screen.getByTestId('telemetry-canvas'), { clientX: 20, clientY: 60, button: 0 });
    const menu = screen.getByRole('menu', { name: /Speed units/ });
    const items = within(menu).getAllByRole('menuitemradio').map(b => b.textContent?.trim());
    expect(items).toEqual(['Default (km/h)', 'mph', 'm/s']);
  });

  it('checks Default when the override is what the unit system already picks', () => {
    localStorage.setItem('quickscope-preferences', JSON.stringify({ unitSystem: 'imperial', unitOverrides: { Speed: 'mph' } }));
    fakeLayout({ width: 1000, height: 400 });
    renderWithPrefs();
    fireEvent.mouseDown(screen.getByTestId('telemetry-canvas'), { clientX: 20, clientY: 60, button: 0 });
    const menu = screen.getByRole('menu', { name: /Speed units/ });
    const checked = within(menu).getAllByRole('menuitemradio').filter(b => b.getAttribute('aria-checked') === 'true');
    expect(checked.map(b => b.textContent?.trim())).toEqual(['Default (mph)']);
  });

  it('does not open for a channel whose units cannot change', () => {
    fakeLayout({ width: 1000, height: 400 });
    renderWithPrefs();
    fireEvent.mouseDown(screen.getByTestId('telemetry-canvas'), { clientX: 20, clientY: 300, button: 0 });
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('does not open in overlay mode', () => {
    fakeLayout({ width: 1000, height: 400 });
    render(
      <PreferencesProvider>
        <TelemetryChart session={speedSession()} activeChannels={[{ channelId: 1, color: '#f00' }, { channelId: 2, color: '#0f0' }]}
          viewRange={null} onViewRangeChange={() => {}} chartMode="overlay" />
      </PreferencesProvider>,
    );
    const canvas = screen.getByTestId('telemetry-canvas');
    for (const x of [5, 20, 40, 990]) fireEvent.mouseDown(canvas, { clientX: x, clientY: 60, button: 0 });
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('does not open from the plot area', () => {
    fakeLayout({ width: 1000, height: 400 });
    renderWithPrefs();
    fireEvent.mouseDown(screen.getByTestId('telemetry-canvas'), { clientX: 500, clientY: 60, button: 0 });
    expect(screen.queryByRole('menu')).toBeNull();
  });
});
