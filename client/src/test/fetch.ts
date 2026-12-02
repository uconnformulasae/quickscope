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

export type Route = (init?: RequestInit) => unknown;

/**
 * Stubs the global fetch with a table of URL paths. A route returns a response
 * (see json()) or a body to send with status 200. A path with no route throws.
 * The table is read on every call, so a test can change routes after stubbing.
 */
export function routeFetch(routes: Record<string, Route>) {
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname;
    const route = routes[path];
    if (!route) throw new Error(`unexpected fetch ${init?.method ?? 'GET'} ${path}`);
    const result = await route(init);
    return typeof (result as Response | null)?.json === 'function' ? result : json(result);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}
