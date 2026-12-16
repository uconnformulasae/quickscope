// @vitest-environment jsdom
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({
  listSessions: vi.fn(),
  updateSessionVideo: vi.fn(),
}));
const handles = vi.hoisted(() => ({
  canKeepVideoHandles: vi.fn(() => true),
  loadVideoHandle: vi.fn(),
  saveVideoHandle: vi.fn(),
  deleteVideoHandle: vi.fn(),
  readPermission: vi.fn(),
  requestReadPermission: vi.fn(),
}));
vi.mock('./api', () => api);
vi.mock('./videoHandleStore', () => handles);

import { useSessionVideo } from './useSessionVideo';
import { dropHeldVideo } from './heldVideo';
import type { VideoFileHandle } from './videoHandleStore';

function handleFor(file: File): VideoFileHandle {
  return { kind: 'file', name: file.name, getFile: vi.fn(async () => file) };
}

beforeEach(() => {
  let next = 0;
  vi.stubGlobal('URL', Object.assign(URL, {
    createObjectURL: vi.fn(() => `blob:video-${++next}`),
    revokeObjectURL: vi.fn(),
  }));
  api.updateSessionVideo.mockResolvedValue({});
  handles.saveVideoHandle.mockResolvedValue(undefined);
  handles.deleteVideoHandle.mockResolvedValue(undefined);
});

afterEach(() => {
  dropHeldVideo('sid');
  localStorage.clear();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe('useSessionVideo', () => {
  it('saves the name and a file handle on attach, without uploading the file', () => {
    api.listSessions.mockResolvedValue([{ id: 'sid' }]);
    const { result } = renderHook(() => useSessionVideo('sid', vi.fn()));
    const file = new File(['x'], 'lap.mp4');
    const handle = handleFor(file);

    act(() => result.current.attach(file, handle));

    expect(result.current.link.objectUrl).toMatch(/^blob:/);
    expect(api.updateSessionVideo).toHaveBeenCalledWith('sid', { name: 'lap.mp4' });
    expect(handles.saveVideoHandle).toHaveBeenCalledWith('sid', handle);
  });

  it('keeps the saved sync when a video is attached before the log finishes loading', async () => {
    // The session lookup never answers in time; the server still has the sync.
    api.listSessions.mockReturnValue(new Promise(() => {}));
    api.updateSessionVideo.mockResolvedValue({ id: 'sid', video_name: 'lap.mp4', video_offset_s: -185 });
    const { result } = renderHook(() => useSessionVideo('sid', vi.fn()));
    const file = new File(['x'], 'lap.mp4');

    act(() => result.current.attach(file, handleFor(file)));

    expect(api.updateSessionVideo).toHaveBeenCalledWith('sid', { name: 'lap.mp4' });
    await waitFor(() => expect(result.current.link.offsetSec).toBe(-185));
  });

  it('brings the alignment back when the same video is removed and attached again', async () => {
    api.listSessions.mockResolvedValue([{ id: 'sid' }]);
    const { result } = renderHook(() => useSessionVideo('sid', vi.fn()));
    const file = new File(['x'], 'lap.mp4');
    act(() => result.current.attach(file, handleFor(file)));
    act(() => result.current.saveOffset(-185));

    act(() => result.current.remove());
    act(() => result.current.attach(file, handleFor(file)));

    expect(result.current.link.offsetSec).toBe(-185);
    expect(api.updateSessionVideo).toHaveBeenLastCalledWith('sid', { name: 'lap.mp4', offset_s: -185 });
  });

  it('does not undo a nudge made while the attach is still saving', async () => {
    api.listSessions.mockResolvedValue([{ id: 'sid' }]);
    let answer: (session: object) => void = () => {};
    api.updateSessionVideo.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
    const { result } = renderHook(() => useSessionVideo('sid', vi.fn()));
    const file = new File(['x'], 'lap.mp4');
    act(() => result.current.attach(file, handleFor(file)));

    act(() => result.current.saveOffset(-3));
    await act(async () => { answer({ id: 'sid', video_offset_s: 0 }); });

    expect(result.current.link.offsetSec).toBe(-3);
  });

  it('reopens the same file after a reload when the browser still allows it', async () => {
    const file = new File(['x'], 'lap.mp4');
    api.listSessions.mockResolvedValue([{ id: 'sid', video_name: 'lap.mp4', video_offset_s: 1.5 }]);
    handles.loadVideoHandle.mockResolvedValue(handleFor(file));
    handles.readPermission.mockResolvedValue('granted');

    const { result } = renderHook(() => useSessionVideo('sid', vi.fn()));

    await waitFor(() => expect(result.current.link.objectUrl).toMatch(/^blob:/));
    expect(result.current.file).toBe(file);
    expect(result.current.link.offsetSec).toBe(1.5);
    expect(result.current.needsReconnect).toBe(false);
  });

  it('asks for one click when the browser wants permission again', async () => {
    const file = new File(['x'], 'lap.mp4');
    api.listSessions.mockResolvedValue([{ id: 'sid', video_name: 'lap.mp4', video_offset_s: 2 }]);
    handles.loadVideoHandle.mockResolvedValue(handleFor(file));
    handles.readPermission.mockResolvedValue('prompt');
    handles.requestReadPermission.mockResolvedValue('granted');

    const { result } = renderHook(() => useSessionVideo('sid', vi.fn()));
    await waitFor(() => expect(result.current.needsReconnect).toBe(true));
    expect(result.current.link.objectUrl).toBeNull();
    expect(result.current.link.name).toBe('lap.mp4');

    await act(async () => { await result.current.reconnect(); });

    expect(result.current.link.objectUrl).toMatch(/^blob:/);
    expect(result.current.link.offsetSec).toBe(2);
    expect(result.current.needsReconnect).toBe(false);
  });

  it('reports a denied reconnect instead of failing silently', async () => {
    const onError = vi.fn();
    api.listSessions.mockResolvedValue([{ id: 'sid', video_name: 'lap.mp4' }]);
    handles.loadVideoHandle.mockResolvedValue(handleFor(new File(['x'], 'lap.mp4')));
    handles.readPermission.mockResolvedValue('prompt');
    handles.requestReadPermission.mockResolvedValue('denied');

    const { result } = renderHook(() => useSessionVideo('sid', onError));
    await waitFor(() => expect(result.current.needsReconnect).toBe(true));
    await act(async () => { await result.current.reconnect(); });

    expect(onError).toHaveBeenCalled();
    expect(result.current.link.objectUrl).toBeNull();
  });

  it('forgets the handle and the name when the video is removed', async () => {
    api.listSessions.mockResolvedValue([{ id: 'sid' }]);
    const { result } = renderHook(() => useSessionVideo('sid', vi.fn()));
    const file = new File(['x'], 'lap.mp4');
    act(() => result.current.attach(file, handleFor(file)));

    act(() => result.current.remove());

    expect(result.current.link).toEqual({ path: null, name: null, offsetSec: 0, objectUrl: null });
    expect(handles.deleteVideoHandle).toHaveBeenCalledWith('sid');
    expect(api.updateSessionVideo).toHaveBeenLastCalledWith('sid', { path: null, name: null, offset_s: 0 });
  });
});
