// @vitest-environment jsdom
import { fireEvent, render, screen } from '@testing-library/react';
import { createRef } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VideoTelemetryOverlay, type CanvasItem } from './VideoTelemetryOverlay';
import type { OverlayChannel } from '../lib/videoOverlay';
import { applyOverlaySettings, DEFAULT_OVERLAY_SETTING, type OverlaySettings } from '../lib/overlaySettings';

const rawChannels: OverlayChannel[] = [
  {
    id: 1,
    label: 'Coolant',
    unit: '°C',
    color: '#f00',
    samples: [{ timestamp: 0, value: 80 }, { timestamp: 20_000, value: 100 }],
  },
  {
    id: 2,
    label: 'Speed',
    unit: 'km/h',
    color: '#0f0',
    samples: [{ timestamp: 0, value: 0 }, { timestamp: 20_000, value: 200 }],
  },
];

function renderOverlay(offsetSec: number, settings: OverlaySettings = {}, items: CanvasItem[] = []) {
  const videoRef = createRef<HTMLVideoElement>();
  let current = 0;
  const utils = render(
    <div>
      <video ref={videoRef} />
      <VideoTelemetryOverlay
        videoRef={videoRef}
        channels={applyOverlaySettings(rawChannels, settings)}
        items={items}
        offsetSec={offsetSec}
        sessionDurationSec={20}
      />
    </div>,
  );
  const video = videoRef.current!;
  Object.defineProperty(video, 'currentTime', { configurable: true, get: () => current });
  Object.defineProperty(video, 'paused', { configurable: true, get: () => true });
  const seekTo = (seconds: number) => {
    current = seconds;
    fireEvent.seeked(video);
  };
  return { ...utils, seekTo };
}

describe('VideoTelemetryOverlay', () => {
  it('shows each open channel at the frame time, with its unit', () => {
    const { seekTo } = renderOverlay(0);
    seekTo(10);
    expect(screen.getByLabelText('Coolant value').textContent).toBe('90.0');
    expect(screen.getByLabelText('Speed value').textContent).toBe('100');
    expect(screen.getByText('°C')).toBeTruthy();
    expect(screen.getByText('km/h')).toBeTruthy();
  });

  it('applies the sync offset before reading the log', () => {
    // offset -5: video 0 s is log 5 s.
    const { seekTo } = renderOverlay(-5);
    seekTo(5);
    expect(screen.getByLabelText('Coolant value').textContent).toBe('90.0');
  });

  it('shows no values for a frame outside the log, and no clock', () => {
    const { seekTo } = renderOverlay(10);
    seekTo(2);
    expect(screen.getByLabelText('Coolant value').textContent).toBe('—');
    expect(screen.queryByText(/Outside the log|AM|PM/)).toBeNull();
  });

  it('draws a ring channel as a gauge filled to its place in the data range', () => {
    const { seekTo } = renderOverlay(0, { Speed: { ...DEFAULT_OVERLAY_SETTING, style: 'ring', name: 'Ground speed' } });
    seekTo(10);

    expect(screen.getByRole('img', { name: 'Ground speed gauge' })).toBeTruthy();
    expect(screen.getByLabelText('Ground speed value').textContent).toBe('100');
    // Speed runs 0 to 200 in the log, so 100 is half way round.
    const fill = screen.getByRole('img', { name: 'Ground speed gauge' }).querySelector('path[pathLength]') as SVGPathElement;
    expect(fill.style.strokeDashoffset).toBe('50');
    expect(fill.style.opacity).toBe('1');
    // Coolant stays a number.
    expect(screen.getByLabelText('Coolant value').textContent).toBe('90.0');
  });

  it('hides an empty ring fill, so its rounded end does not draw a dot', () => {
    const { seekTo } = renderOverlay(0, { Speed: { ...DEFAULT_OVERLAY_SETTING, style: 'ring' } });
    seekTo(0);
    const fill = screen.getByRole('img', { name: 'Speed gauge' }).querySelector('path[pathLength]') as SVGPathElement;
    expect(fill.style.opacity).toBe('0');
  });

  it('turns a number red past its critical level', () => {
    const { seekTo } = renderOverlay(0, { Coolant: { ...DEFAULT_OVERLAY_SETTING, warn: 85, crit: 95 } });
    seekTo(2);
    expect(screen.getByLabelText('Coolant value').style.color).toBe('');
    seekTo(18);
    expect(screen.getByLabelText('Coolant value').style.color).not.toBe('');
  });

  it('marks the highest speed so far on a ring', () => {
    const { seekTo } = renderOverlay(0, { Speed: { ...DEFAULT_OVERLAY_SETTING, style: 'ring', showPeak: true } });
    seekTo(10);
    const peak = screen.getByTestId('ring-peak') as unknown as SVGPathElement;
    expect(peak.style.opacity).toBe('1');
    // The last sample at or before 10 s is the 0 km/h one, so the mark sits at the start.
    expect(Number(peak.style.strokeDashoffset)).toBeCloseTo(0.8);
  });

  describe('canvas items', () => {
    const context = {} as CanvasRenderingContext2D;
    beforeEach(() => {
      vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context as never);
      Object.assign(context, { setTransform: vi.fn(), clearRect: vi.fn() });
      vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(200);
      vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(100);
    });
    afterEach(() => vi.restoreAllMocks());

    it('paints an added item with the session time of the frame', () => {
      const paint = vi.fn();
      const { seekTo } = renderOverlay(-2, {}, [{ key: 'item:a', label: 'G-G diagram', aspect: 1, size: 0.3, paint }]);
      seekTo(3);

      expect(screen.getByRole('img', { name: 'G-G diagram' })).toBeTruthy();
      expect(paint).toHaveBeenLastCalledWith(context, 200, 100, 5000, true);
    });

    it('keeps drawing other items when one throws, and reports it once', () => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      const good = vi.fn();
      const { seekTo } = renderOverlay(0, {}, [
        { key: 'item:bad', label: 'Bad', aspect: 1, size: 0.3, paint: () => { throw new Error('boom'); } },
        { key: 'item:good', label: 'Good', aspect: 1, size: 0.3, paint: good },
      ]);
      seekTo(1);
      seekTo(2);

      expect(good).toHaveBeenCalled();
      expect(error.mock.calls.filter(([message]) => String(message).includes('item:bad'))).toHaveLength(1);
    });
  });
});
