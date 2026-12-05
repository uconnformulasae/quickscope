// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SessionVideoPanel } from './SessionVideoPanel';
import { createCursorStore } from '../lib/cursorStore';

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

function renderPanel(offsetSec = 5, sourceFile: File | null = null) {
  const cursorStore = createCursorStore();
  cursorStore.set(0);
  const seekVideoRef = { current: (_sessionTimeSec: number) => {} };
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
    await waitFor(() => expect(screen.getByText(/From file/)).toBeTruthy());
    expect((screen.getByLabelText('Frames per second') as HTMLSelectElement).value).toBe('60');
    fireEvent.click(screen.getByRole('button', { name: '+1 frame' }));
    expect(onOffsetChange).toHaveBeenCalledWith(5 + 1 / 60);
  });

  it('nudges the offset by one frame at the selected rate', () => {
    const { onOffsetChange } = renderPanel(5);
    fireEvent.click(screen.getByRole('button', { name: '+1 frame' }));
    expect(onOffsetChange).toHaveBeenCalledWith(5 + 1 / 30);

    fireEvent.change(screen.getByLabelText('Frames per second'), { target: { value: '60' } });
    fireEvent.click(screen.getByRole('button', { name: '-1 frame' }));
    expect(onOffsetChange).toHaveBeenLastCalledWith(5 - 1 / 60);
    expect(screen.getByText('1 frame = 17 ms')).toBeTruthy();
  });

  it('aligns the offset from the video frame and the chart cursor', () => {
    const { clock, cursorStore, onOffsetChange } = renderPanel(0);
    cursorStore.set(10);
    clock.set(12.5);
    fireEvent.click(screen.getByRole('button', { name: 'Align this frame' }));
    expect(onOffsetChange).toHaveBeenCalledWith(2.5);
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
