import { vi } from 'vitest';

/** A fetch response carrying `body`. Its body can be read any number of times, so one value can answer several calls. */
export function json(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: '',
    json: async () => body,
    blob: async () => new Blob([JSON.stringify(body)]),
  } as Response;
}

/**
 * A fetch response in the backend's binary array format (see lib/binaryArrays.ts).
 * Encodes it the way backend/services/binary_arrays.py does, so a test that
 * round-trips through decodeArrays checks the real layout.
 */
export function binaryArrays(meta: unknown, arrays: number[][]): Response {
  const header = new TextEncoder().encode(
    JSON.stringify({ v: 1, counts: arrays.map(a => a.length), meta }),
  );
  const headerEnd = 4 + header.length;
  const dataStart = headerEnd + ((8 - (headerEnd % 8)) % 8);
  const bytes = new Uint8Array(dataStart + arrays.reduce((n, a) => n + a.length * 8, 0));
  new DataView(bytes.buffer).setUint32(0, header.length, true);
  bytes.set(header, 4);
  let offset = dataStart;
  for (const a of arrays) {
    new Float64Array(bytes.buffer, offset, a.length).set(a);
    offset += a.length * 8;
  }
  return {
    ok: true,
    status: 200,
    statusText: '',
    arrayBuffer: async () => bytes.buffer,
  } as Response;
}

/** A `/api/data` response carrying `channels`, in the order they are given. */
export function channelDataResponse(
  channels: Record<string, { timestamps: number[]; values: number[] }>,
): Response {
  return binaryArrays(
    { names: Object.keys(channels) },
    Object.values(channels).flatMap(c => [c.timestamps, c.values]),
  );
}

export type Route = (init?: RequestInit) => unknown;

function isResponse(value: unknown): value is Response {
  const r = value as Response | null;
  return typeof r?.json === 'function' || typeof r?.arrayBuffer === 'function';
}

/**
 * Stubs the global fetch with a table of URL paths. A route returns a response
 * (see json(), binaryArrays()) or a body to send as JSON with status 200. A path
 * with no route throws. The table is read on every call, so a test can change
 * routes after stubbing.
 */
export function routeFetch(routes: Record<string, Route>) {
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname;
    const route = routes[path];
    if (!route) throw new Error(`unexpected fetch ${init?.method ?? 'GET'} ${path}`);
    const result = await route(init);
    return isResponse(result) ? result : json(result);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}
