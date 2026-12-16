// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SessionVideoPanel } from './SessionVideoPanel';
import { createCursorStore } from '../lib/cursorStore';
import type { SeekVideo } from '../lib/video-sync';

function stubVideoClock(video: HTMLVideoElement) {
  let current = 0;
  Object.defineProperty(video, 'duration', { configurable: true, get: () => 60 });
  Object.defineProperty(video, 'currentTime', {
    configurable: true,
    get: () => current,
    set: (value: number) => { current = value; },
  });
  return {
    set: (value: number) => { current = value; },
    get: () => current,
  };
}

function u32(value: number): Uint8Array {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value);
  return bytes;
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function box(type: string, payload: Uint8Array): Uint8Array {
  return concat(u32(8 + payload.length), new TextEncoder().encode(type), payload);
}

/** Tiny MP4 whose video track runs at 60 fps (timescale 600, sample delta 10). */
function mp4At60Fps(): Uint8Array {
  const mdhd = new Uint8Array(24);
  new DataView(mdhd.buffer).setUint32(12, 600);
  const hdlr = new Uint8Array(12);
  hdlr.set(new TextEncoder().encode('vide'), 8);
  const stts = new Uint8Array(16);
  const view = new DataView(stts.buffer);
  view.setUint32(4, 1);
  view.setUint32(8, 10);
  view.setUint32(12, 10);
  const stbl = box('stbl', box('stts', stts));
  const mdia = box('mdia', concat(box('mdhd', mdhd), box('hdlr', hdlr), box('minf', stbl)));
  return concat(box('ftyp', new TextEncoder().encode('isom')), box('moov', box('trak', mdia)));
}

function renderPanel(
  offsetSec = 5,
  sourceFile: File | null = null,
  logStartMs: number | null = null,
  fill = false,
) {
  const cursorStore = createCursorStore();
  cursorStore.set(0);
  const seekVideoRef: { current: SeekVideo } = { current: () => {} };
  const onOffsetChange = vi.fn();
  render(
    <SessionVideoPanel
      sessionId="sid"
      sessionDurationSec={120}
      cursorStore={cursorStore}
      videoPath="D:\\videos\\lap.mp4"
      objectUrl={null}
      offsetSec={offsetSec}
      linkPaused={false}
      seekVideoRef={seekVideoRef}
      sourceFile={sourceFile}
      logStartMs={logStartMs}
      fill={fill}
      onAttach={() => {}}
      onOffsetChange={onOffsetChange}
      onRemove={() => {}}
    />,
  );
  const video = document.querySelector('video') as HTMLVideoElement;
  const clock = stubVideoClock(video);
  return { cursorStore, video, clock, onOffsetChange, seekVideoRef };
}

describe('SessionVideoPanel', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new Error('no network'))));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('reads the frame rate from the video and steps one frame at that rate', async () => {
    const file = new File([mp4At60Fps()], 'lap.mp4');
    const { onOffsetChange } = renderPanel(5, file);
    await waitFor(() => expect(screen.getByText(/From file · 60 fps/)).toBeTruthy());
    expect(screen.queryByRole('combobox')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '+1 frame' }));
    expect(onOffsetChange).toHaveBeenCalledWith(5 - 1 / 60);
  });

  it('steps one frame at 30 fps when the file does not say, with no rate control', async () => {
    const { onOffsetChange } = renderPanel(5);
    await waitFor(() => expect(screen.getByText('30 fps · 1 frame = 33 ms')).toBeTruthy());
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(screen.queryByText(/From file/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '+1 frame' }));
    expect(onOffsetChange).toHaveBeenCalledWith(5 - 1 / 30);
  });

  it('shows where the video starts in the log, as a log time', () => {
    renderPanel(-180);
    const input = screen.getByLabelText('Log time at video start') as HTMLInputElement;
    expect(input.value).toBe('3:00');
  });

  it('syncs from the log time typed for video 0:00', () => {
    const { onOffsetChange } = renderPanel(0);
    const input = screen.getByLabelText('Log time at video start');
    fireEvent.change(input, { target: { value: '3:00' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onOffsetChange).toHaveBeenCalledWith(-180);
  });

  it('moves the log time at video 0:00 later with +1 s', () => {
    const { onOffsetChange } = renderPanel(-180);
    fireEvent.click(screen.getByRole('button', { name: '+1 s' }));
    // Video 0:00 is now log 3:01.
    expect(onOffsetChange).toHaveBeenCalledWith(-181);
  });

  it('syncs from the real clock time of video 0:00 when the log start is known', () => {
    const logStart = new Date(2026, 11, 5, 17, 59, 52).getTime();
    const { onOffsetChange } = renderPanel(-113, null, logStart);
    const input = screen.getByLabelText('Clock time at video start') as HTMLInputElement;
    expect(input.value).toBe('6:01:45 PM');
    fireEvent.change(input, { target: { value: '6:03:04' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onOffsetChange).toHaveBeenCalledWith(-192);
  });

  it('keeps a sub-second sync when the box loses focus unchanged', () => {
    const logStart = new Date(2026, 11, 5, 17, 59, 52).getTime();
    const { onOffsetChange } = renderPanel(-113.04, null, logStart);
    fireEvent.blur(screen.getByLabelText('Clock time at video start'));
    expect(onOffsetChange).not.toHaveBeenCalled();
  });

  it('puts the saved time back when the typed text is not a time', () => {
    const { onOffsetChange } = renderPanel(-180);
    const input = screen.getByLabelText('Log time at video start') as HTMLInputElement;
    fireEvent.change(input, { target: { value: '3 min' } });
    fireEvent.blur(input);
    expect(onOffsetChange).not.toHaveBeenCalled();
    expect(input.value).toBe('3:00');
  });

  it('keeps the dragged height and its resize handle with the graphs shown', () => {
    const { video } = renderPanel(5);
    expect(video.style.height).not.toBe('');
    expect(screen.getByRole('separator', { name: 'Resize video' })).toBeTruthy();
  });

  it('fills the view, with no resize handle, when the graphs are hidden', () => {
    const { video } = renderPanel(5, null, null, true);
    expect(video.style.height).toBe('');
    expect(video.className).toContain('h-full');
    expect(screen.queryByRole('separator', { name: 'Resize video' })).toBeNull();
  });

  describe('align this frame', () => {
    function startAligning(offsetSec = 0) {
      const panel = renderPanel(offsetSec);
      const pause = vi.fn();
      panel.video.pause = pause;
      panel.clock.set(12.5);
      fireEvent.click(screen.getByRole('button', { name: 'Align this frame' }));
      return { ...panel, pause };
    }

    it('pauses the video and asks for the matching point on the graph', () => {
      const { pause, onOffsetChange } = startAligning();
      expect(pause).toHaveBeenCalled();
      expect(screen.getByRole('status').textContent).toMatch(/Click the point on the graph/);
      expect(onOffsetChange).not.toHaveBeenCalled();
    });

    it('syncs the held frame to the clicked graph time without moving the video', () => {
      const { clock, seekVideoRef, onOffsetChange } = startAligning();
      act(() => seekVideoRef.current(10, 'chart-click'));
      expect(onOffsetChange).toHaveBeenCalledWith(2.5);
      expect(clock.get()).toBe(12.5);
      expect(screen.queryByRole('status')).toBeNull();
      expect(screen.getByRole('button', { name: 'Align this frame' })).toBeTruthy();
    });

    it('ignores jumps that are not graph clicks, like the lap table', () => {
      const { clock, seekVideoRef, onOffsetChange } = startAligning();
      act(() => seekVideoRef.current(40));
      expect(onOffsetChange).not.toHaveBeenCalled();
      expect(clock.get()).toBe(12.5);
    });

    it('does not move the chart cursor while the frame is being picked', () => {
      const { video, clock, cursorStore } = startAligning();
      clock.set(20);
      fireEvent.timeUpdate(video);
      expect(cursorStore.get()).toBe(0);
    });

    it('cancels with Escape or the button, leaving the sync alone', () => {
      const { seekVideoRef, onOffsetChange } = startAligning(5);
      fireEvent.keyDown(window, { key: 'Escape' });
      expect(screen.queryByRole('status')).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Align this frame' }));
      fireEvent.click(screen.getByRole('button', { name: 'Cancel align' }));
      act(() => seekVideoRef.current(10, 'chart-click'));
      expect(onOffsetChange).not.toHaveBeenCalled();
    });
  });

  it('moves the cursor from a video time update without seeking the video back', () => {
    const { video, clock, cursorStore } = renderPanel(5);
    fireEvent.seeked(video);
    clock.set(12.5);
    fireEvent.timeUpdate(video);
    expect(cursorStore.get()).toBe(7.5);
    expect(clock.get()).toBe(12.5);
  });

  it('seeks the video when the chart cursor is placed, and does not echo that seek', () => {
    const { clock, cursorStore, seekVideoRef, video } = renderPanel(5);
    cursorStore.set(10);
    seekVideoRef.current(10);
    expect(clock.get()).toBe(15);
    fireEvent.seeked(video);
    fireEvent.timeUpdate(video);
    expect(cursorStore.get()).toBe(10);
    expect(clock.get()).toBe(15);
  });
});
