import { describe, expect, it } from 'vitest';
import { decodeArrays, toNumbers } from './binaryArrays';
import { binaryArrays } from '../test/fetch';

async function roundTrip(meta: unknown, arrays: number[][]) {
  return decodeArrays(await binaryArrays(meta, arrays).arrayBuffer());
}

describe('decodeArrays', () => {
  it('returns the header metadata and one view per array', async () => {
    const { meta, arrays } = await roundTrip({ names: ['a', 'b'] }, [[0, 1], [2.5], []]);
    expect(meta).toEqual({ names: ['a', 'b'] });
    expect(arrays.map(a => [...a])).toEqual([[0, 1], [2.5], []]);
  });

  it('keeps float64 values exactly, signed zero and extremes included', async () => {
    const values = [-0, 0, 0.1, 1 / 3, 5e-324, 1.7976931348623157e308, -1e-7];
    const { arrays } = await roundTrip({}, [values]);
    expect([...arrays[0]]).toEqual(values);
    expect(Object.is(arrays[0][0], -0)).toBe(true);
    expect(Object.is(arrays[0][1], 0)).toBe(true);
  });

  it('carries NaN and both infinities through unchanged', async () => {
    const { arrays } = await roundTrip({}, [[NaN, Infinity, -Infinity, 1]]);
    expect(Object.is(arrays[0][0], NaN)).toBe(true);
    expect(arrays[0][1]).toBe(Infinity);
    expect(arrays[0][2]).toBe(-Infinity);
    expect(arrays[0][3]).toBe(1);
  });

  it('decodes a header whose unicode metadata pushes the padding around', async () => {
    // A multi-byte name changes the header length, so the arrays land on a
    // different pad; they must still be readable as Float64Array views.
    const { meta, arrays } = await roundTrip({ names: ['Ünïcode ⚡'] }, [[1], [2]]);
    expect(meta).toEqual({ names: ['Ünïcode ⚡'] });
    expect(arrays.map(a => [...a])).toEqual([[1], [2]]);
  });

  it('refuses a format version it does not know', async () => {
    const body = await binaryArrays({}, [[1]]).arrayBuffer();
    const headerLength = new DataView(body).getUint32(0, true);
    const header = JSON.parse(new TextDecoder().decode(new Uint8Array(body, 4, headerLength)));
    const bumped = new TextEncoder().encode(JSON.stringify({ ...header, v: 2 }));
    new Uint8Array(body).set(bumped, 4);
    new DataView(body).setUint32(0, bumped.length, true);
    expect(() => decodeArrays(body)).toThrow('Unsupported binary array format: v2');
  });
});

describe('toNumbers', () => {
  it('copies a view into a plain array, signed zero kept', () => {
    const out = toNumbers(new Float64Array([-0, 1.5, 5e-324]));
    expect(Array.isArray(out)).toBe(true);
    expect(out).toEqual([-0, 1.5, 5e-324]);
    expect(Object.is(out[0], -0)).toBe(true);
  });
});
