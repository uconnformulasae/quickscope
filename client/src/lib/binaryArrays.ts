/**
 * Decoder for the backend's opt-in binary array format, which it writes and
 * documents in backend/services/binary_arrays.py.
 *
 * The backend spends over a second turning a session's samples into JSON text
 * that this client turns straight back into numbers. Asking for this format
 * instead skips both halves of that round trip. Its header is padded so each
 * array lands 8-byte aligned, which is what lets them be views on the response
 * buffer rather than copies of it.
 */

export const ARRAYS_MEDIA_TYPE = 'application/vnd.quickscope.arrays+binary';

const FORMAT_VERSION = 1;

export interface DecodedArrays<Meta> {
  meta: Meta;
  arrays: Float64Array[];
}

/** The view's values as a plain array. `Array.from` runs the iterator protocol
 *  over a typed array, which measures about 6x this loop on a 136k channel. */
export function toNumbers(view: Float64Array): number[] {
  const out = new Array<number>(view.length);
  for (let i = 0; i < view.length; i++) out[i] = view[i];
  return out;
}

export function decodeArrays<Meta>(buffer: ArrayBuffer): DecodedArrays<Meta> {
  const headerLength = new DataView(buffer).getUint32(0, true);
  const header = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, 4, headerLength)));
  if (header.v !== FORMAT_VERSION) {
    throw new Error(`Unsupported binary array format: v${header.v}`);
  }
  let offset = 4 + headerLength;
  offset += (8 - (offset % 8)) % 8;
  const arrays = (header.counts as number[]).map((count) => {
    const array = new Float64Array(buffer, offset, count);
    offset += count * 8;
    return array;
  });
  return { meta: header.meta as Meta, arrays };
}
