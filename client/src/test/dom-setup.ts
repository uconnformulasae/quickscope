/**
 * Shared setup for component tests. Import it first in any test file that
 * starts with `// @vitest-environment jsdom`.
 *
 * jsdom has no layout engine, no canvas and no ResizeObserver, so this stubs
 * just enough of them for components to mount.
 */
import { afterEach } from 'vitest';
import { cleanup, configure } from '@testing-library/react';

afterEach(cleanup);

// The default 1 s findBy* wait times out on a loaded CI runner with every
// worker rendering at once; a slow first render is not a failure.
configure({ asyncUtilTimeout: 5000 });

class ResizeObserverStub {
  private cb: ResizeObserverCallback;
  constructor(cb: ResizeObserverCallback) { this.cb = cb; }
  observe(target: Element) {
    this.cb([{ target, contentRect: target.getBoundingClientRect() } as ResizeObserverEntry], this as unknown as ResizeObserver);
  }
  unobserve() {}
  disconnect() {}
}
globalThis.ResizeObserver ??= ResizeObserverStub as unknown as typeof ResizeObserver;

// Never reports intersections: lazy-loaded thumbnails just stay placeholders.
class IntersectionObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
  takeRecords() { return []; }
}
globalThis.IntersectionObserver ??= IntersectionObserverStub as unknown as typeof IntersectionObserver;

// No 2D context in jsdom: components must cope with getContext() === null.
if (typeof HTMLCanvasElement !== 'undefined') {
  HTMLCanvasElement.prototype.getContext = (() => null) as typeof HTMLCanvasElement.prototype.getContext;
}
