// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Plotly } from './analysis-helpers';

type PlotlyWindow = Window & { Plotly?: Plotly };

const fake = { react: vi.fn(), relayout: vi.fn(), purge: vi.fn() } as unknown as Plotly;
const scripts = () => [...document.querySelectorAll<HTMLScriptElement>('script[src*="plotly"]')];
const flush = () => new Promise(resolve => setTimeout(resolve, 0));

/** jsdom doesn't fetch script tags, so the test decides when the bundle lands. */
const arrive = async () => {
  (window as PlotlyWindow).Plotly = fake;
  scripts().at(-1)?.dispatchEvent(new Event('load'));
  await flush();
};

beforeEach(() => {
  vi.resetModules();
  delete (window as PlotlyWindow).Plotly;
  scripts().forEach(s => s.remove());
  vi.stubGlobal('requestIdleCallback', (cb: () => void) => { cb(); return 1; });
});

describe('ensurePlotly', () => {
  it('fetches the bundle once and hands it to every caller', async () => {
    const { ensurePlotly } = await import('./analysis-helpers');
    const seen: Plotly[] = [];
    ensurePlotly(p => seen.push(p));
    ensurePlotly(p => seen.push(p));

    expect(scripts()).toHaveLength(1);
    await arrive();
    expect(seen).toEqual([fake, fake]);

    ensurePlotly(p => seen.push(p));
    await flush();
    expect(seen).toHaveLength(3);
    expect(scripts()).toHaveLength(1);
  });

  it('fetches nothing more after warmPlotly has loaded it', async () => {
    const { ensurePlotly, warmPlotly } = await import('./analysis-helpers');
    warmPlotly();
    expect(scripts()).toHaveLength(1);
    warmPlotly();
    await arrive();

    const seen: Plotly[] = [];
    ensurePlotly(p => seen.push(p));
    await flush();
    expect(seen).toEqual([fake]);
    expect(scripts()).toHaveLength(1);
  });

  it('retries after a failed load', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { ensurePlotly } = await import('./analysis-helpers');
    const seen: Plotly[] = [];
    ensurePlotly(p => seen.push(p));
    scripts()[0].dispatchEvent(new Event('error'));
    await flush();
    expect(seen).toEqual([]);

    ensurePlotly(p => seen.push(p));
    expect(scripts()).toHaveLength(2);
    await arrive();
    expect(seen).toEqual([fake]);
  });
});
