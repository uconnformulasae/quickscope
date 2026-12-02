// @vitest-environment jsdom
import '../../test/dom-setup';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { useLiveStream } from './useLiveStream';

/** Scriptable stand-in for the browser WebSocket. */
class FakeSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static all: FakeSocket[] = [];

  readyState = FakeSocket.CONNECTING;
  onmessage: ((e: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;
  sent: string[] = [];

  constructor(public url: string) { FakeSocket.all.push(this); }
  send(data: string) { this.sent.push(data); }
  // Like the browser, closing only queues the close event; tests fire it.
  close() { this.readyState = FakeSocket.CLOSING; }

  open() { this.readyState = FakeSocket.OPEN; }
  message(msg: unknown) {
    act(() => this.onmessage?.({ data: typeof msg === 'string' ? msg : JSON.stringify(msg) }));
  }
  fireClose() { this.readyState = FakeSocket.CLOSED; act(() => this.onclose?.()); }
  fail() { act(() => this.onerror?.()); this.fireClose(); }
}

const device = { ip: '10.0.0.1', model: 'EVO5', serial: '740', vehicle: 'CT16' };
const latestSocket = () => FakeSocket.all[FakeSocket.all.length - 1];

function streaming() {
  const hook = renderHook(() => useLiveStream());
  const ws = latestSocket();
  ws.open();
  ws.message({ type: 'connected', device });
  ws.message({ type: 'snapshot', ts: 1, subsystem: 'Syst', channels: { RPM: 1000 } });
  return { hook, ws };
}

beforeEach(() => {
  FakeSocket.all = [];
  vi.useFakeTimers();
  vi.stubGlobal('WebSocket', FakeSocket);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('useLiveStream', () => {
  it('connects to the live endpoint on mount', () => {
    const { result } = renderHook(() => useLiveStream());
    expect(FakeSocket.all).toHaveLength(1);
    expect(latestSocket().url).toMatch(/^ws:\/\/.*\/api\/live\/ws$/);
    expect(result.current.status).toBe('connecting');
  });

  it('prefills the device from the AiM status before the WS answers', () => {
    const { result } = renderHook(() =>
      useLiveStream({ ip: '10.0.0.9', ssid: 'AiM', device_name: 'Logger' }),
    );
    expect(result.current.device).toEqual({ ip: '10.0.0.9', model: '', serial: '', vehicle: 'Logger' });
  });

  it('switches to streaming on "connected" and records snapshots', () => {
    const { result } = renderHook(() => useLiveStream());
    const ws = latestSocket();
    ws.open();
    ws.message({ type: 'connected', device });
    expect(result.current.status).toBe('streaming');
    expect(result.current.device).toEqual(device);

    ws.message({ type: 'snapshot', ts: 5, subsystem: 'Syst', channels: { RPM: 1000 } });
    expect(result.current.latest).toEqual({ ts: 5, subsystem: 'Syst', raw: '', channels: { RPM: 1000 }, units: {} });
    expect(result.current.totalReceived).toBe(1);
  });

  it('applies every message in a batch in order', () => {
    const { result } = renderHook(() => useLiveStream());
    const ws = latestSocket();
    ws.message({ type: 'connected', device });
    ws.message({
      type: 'batch',
      messages: [
        { type: 'snapshot', ts: 1, subsystem: 'Syst', channels: { RPM: 1 } },
        { type: 'heartbeat' },
        { type: 'snapshot', ts: 2, subsystem: 'Syst', raw: 'AAAA', channels: { RPM: 2 } },
      ],
    });
    expect(result.current.totalReceived).toBe(2);
    expect(result.current.latest).toEqual({ ts: 2, subsystem: 'Syst', raw: 'AAAA', channels: { RPM: 2 }, units: {} });
  });

  it('carries the last units onto snapshots that arrive without them', () => {
    const { result } = renderHook(() => useLiveStream());
    const ws = latestSocket();
    ws.message({ type: 'connected', device });
    ws.message({ type: 'snapshot', ts: 1, subsystem: 'Syst', channels: { RPM: 1 }, units: { RPM: 'rpm' } });
    ws.message({ type: 'snapshot', ts: 2, subsystem: 'Syst', channels: { RPM: 2 } });
    expect(result.current.latest?.units).toEqual({ RPM: 'rpm' });
  });

  it('flags device reconnects without clearing the last values', () => {
    const { result } = renderHook(() => useLiveStream());
    const ws = latestSocket();
    ws.message({ type: 'connected', device });
    ws.message({ type: 'snapshot', ts: 1, subsystem: 'Syst', channels: { RPM: 1 } });
    ws.message({ type: 'status', state: 'reconnecting', attempt: 1 });
    expect(result.current.reconnecting).toBe(true);
    expect(result.current.latest?.ts).toBe(1);

    ws.message({ type: 'status', state: 'live', gap_ms: 900 });
    expect(result.current.reconnecting).toBe(false);
  });

  it('ignores non-JSON frames', () => {
    const { result } = renderHook(() => useLiveStream());
    latestSocket().message('not json');
    expect(result.current.status).toBe('connecting');
  });

  it('shows backend errors and closes the socket', () => {
    const { result } = renderHook(() => useLiveStream());
    const ws = latestSocket();
    ws.open();
    ws.message({ type: 'error', message: 'device refused' });
    expect(result.current.status).toBe('error');
    expect(result.current.error).toBe('device refused');
    expect(ws.sent).toEqual(['stop']);
    expect(ws.readyState).toBe(FakeSocket.CLOSING);
  });

  it('returns to idle when the socket closes cleanly before the device connects', () => {
    // A close after 'connected' reconnects instead.
    const { result } = renderHook(() => useLiveStream());
    const ws = latestSocket();
    ws.message({ type: 'status', state: 'reconnecting' });
    ws.fireClose();
    expect(result.current.status).toBe('idle');
    expect(result.current.reconnecting).toBe(false);
  });

  it('drops snapshots while paused and resumes afterwards', () => {
    const { result } = renderHook(() => useLiveStream());
    const ws = latestSocket();
    ws.message({ type: 'connected', device });
    act(() => result.current.togglePause());
    expect(result.current.status).toBe('paused');
    ws.message({ type: 'snapshot', ts: 1, subsystem: 'Syst', channels: {} });
    expect(result.current.totalReceived).toBe(0);

    act(() => result.current.togglePause());
    expect(result.current.status).toBe('streaming');
    ws.message({ type: 'snapshot', ts: 2, subsystem: 'Syst', channels: {} });
    expect(result.current.totalReceived).toBe(1);
  });

  it('disconnect sends stop and closes, keeping the last values until the next connect', () => {
    const { hook: { result }, ws } = streaming();
    act(() => result.current.disconnect());
    expect(ws.sent).toEqual(['stop']);
    expect(ws.readyState).toBe(FakeSocket.CLOSING);
    // The dashboard shows the last values dimmed after a disconnect.
    expect(result.current).toMatchObject({ status: 'idle', totalReceived: 1 });
    expect(result.current.latest?.ts).toBe(1);

    act(() => result.current.connect());
    expect(result.current.totalReceived).toBe(0);
  });

  it('connect is a no-op while a socket is already open, and reconnects after disconnect', () => {
    const { result } = renderHook(() => useLiveStream());
    act(() => result.current.connect());
    expect(FakeSocket.all).toHaveLength(1);

    act(() => result.current.disconnect());
    act(() => result.current.connect());
    expect(FakeSocket.all).toHaveLength(2);
  });

  it('closes a still-connecting socket on unmount without sending stop', () => {
    const { unmount } = renderHook(() => useLiveStream());
    const ws = latestSocket();
    unmount();
    expect(ws.sent).toEqual([]);
    expect(ws.readyState).toBe(FakeSocket.CLOSING);
  });

  it('reports a failed first connect instead of retrying', () => {
    const { result } = renderHook(() => useLiveStream());
    latestSocket().fail();
    expect(result.current.status).toBe('error');
    expect(result.current.error).toBe('WebSocket connection failed');
    act(() => { vi.advanceTimersByTime(30_000); });
    expect(FakeSocket.all).toHaveLength(1);
  });

  it('reopens a socket that drops mid-stream, keeping the last values', () => {
    const { hook, ws } = streaming();
    ws.fireClose();
    expect(hook.result.current.reconnecting).toBe(true);
    expect(hook.result.current.latest?.channels?.RPM).toBe(1000);

    act(() => { vi.advanceTimersByTime(1000); });
    expect(FakeSocket.all).toHaveLength(2);
    latestSocket().open();
    latestSocket().message({ type: 'connected', device });
    expect(hook.result.current.status).toBe('streaming');
    expect(hook.result.current.reconnecting).toBe(false);
    // An automatic re-open is not a fresh connect: the count carries on.
    expect(hook.result.current.totalReceived).toBe(1);
  });

  it('backs off between failed reconnect attempts', () => {
    const { ws } = streaming();
    ws.fireClose();
    act(() => { vi.advanceTimersByTime(1000); });
    latestSocket().fail();
    act(() => { vi.advanceTimersByTime(1999); });
    expect(FakeSocket.all).toHaveLength(2);
    act(() => { vi.advanceTimersByTime(1); });
    expect(FakeSocket.all).toHaveLength(3);
  });

  it('does not reconnect after the backend sends an error frame', () => {
    const { hook, ws } = streaming();
    act(() => {
      ws.message({ type: 'error', message: 'Live view is already open in another window.' });
      ws.fireClose();
    });
    act(() => { vi.advanceTimersByTime(30_000); });
    expect(FakeSocket.all).toHaveLength(1);
    expect(hook.result.current.status).toBe('error');
    expect(hook.result.current.error).toMatch(/already open/);
  });

  it('does not reconnect after the user disconnects', () => {
    const { hook, ws } = streaming();
    act(() => hook.result.current.disconnect());
    ws.fireClose();
    act(() => { vi.advanceTimersByTime(30_000); });
    expect(FakeSocket.all).toHaveLength(1);
    expect(hook.result.current.status).toBe('idle');
    expect(hook.result.current.reconnecting).toBe(false);
  });

  it('ignores the old socket closing after disconnect + immediate connect', () => {
    const { hook, ws } = streaming();
    act(() => {
      hook.result.current.disconnect();
      hook.result.current.connect();
    });
    // The old socket's close event lands after the new socket opened.
    ws.fireClose();
    expect(hook.result.current.reconnecting).toBe(false);
    expect(hook.result.current.status).toBe('connecting');
    act(() => { vi.advanceTimersByTime(30_000); });
    expect(FakeSocket.all).toHaveLength(2);
  });
});
