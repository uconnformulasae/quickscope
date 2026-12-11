import { describe, expect, it } from 'vitest';
import { colorChannelOptions, formatLegendValue, valuesAtTimes } from './gps-color';
import { makeChannel, makeSamples, makeSession } from '../test-fixtures';
import type { DerivedChannel } from './useXRKStore';

const derived = (id: number, name: string): DerivedChannel =>
  ({ id, name, units: 'bar', mode: 'formula', expression: '1', color: '#fff' });

describe('colorChannelOptions', () => {
  it('lists recorded channels and evaluated derived channels, sorted by name', () => {
    const session = makeSession({
      channels: new Map([
        [1, makeChannel(1, 'RPM', { units: 'rpm' })],
        [2, makeChannel(2, 'Brake Pressure', { units: 'bar' })],
        [3, makeChannel(3, 'Unused', { fileSampleCount: 0 })],
      ]),
    });
    const derivedSamples = new Map([[10001, makeSamples([1, 2])]]);

    const names = colorChannelOptions(session, [derived(10001, 'Brake Bias'), derived(10002, 'Pending')], derivedSamples)
      .map(o => o.name);

    expect(names).toEqual(['Brake Bias', 'Brake Pressure', 'RPM']);
  });

  it('counts loaded samples when the backend sample count is unknown', () => {
    const session = makeSession({
      channels: new Map([[1, makeChannel(1, 'Throttle', { fileSampleCount: undefined })]]),
      samples: new Map([[1, makeSamples([0, 50])]]),
    });

    expect(colorChannelOptions(session, [], new Map()).map(o => o.name)).toEqual(['Throttle']);
  });

  it('skips a derived channel that shadows a session channel name', () => {
    const session = makeSession({ channels: new Map([[1, makeChannel(1, 'Brake')]]) });
    const options = colorChannelOptions(session, [derived(10001, 'Brake')], new Map([[10001, makeSamples([1])]]));

    expect(options).toHaveLength(1);
    expect(options[0].isDerived).toBe(false);
  });
});

describe('valuesAtTimes', () => {
  it('takes the nearest sample for each time', () => {
    expect(valuesAtTimes(makeSamples([10, 20, 30]), [0, 400, 600, 2000])).toEqual([10, 10, 20, 30]);
  });

  it('is NaN beyond the max gap and for an empty channel', () => {
    const [inside, outside] = valuesAtTimes(makeSamples([10, 20]), [1500, 5000], 1000);
    expect(inside).toBe(20);
    expect(outside).toBeNaN();
    expect(valuesAtTimes([], [0])[0]).toBeNaN();
  });
});

describe('formatLegendValue', () => {
  it('adds decimals as the range narrows', () => {
    expect(formatLegendValue(120.4, 0, 120.4)).toBe('120');
    expect(formatLegendValue(4.26, 0, 4.26)).toBe('4.3');
    expect(formatLegendValue(-0.812, -0.812, 0.1)).toBe('-0.81');
  });
});
