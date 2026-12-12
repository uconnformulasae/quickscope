// @vitest-environment jsdom
import { fireEvent, render, screen } from '@testing-library/react';
import { createRef } from 'react';
import { describe, expect, it } from 'vitest';
import { VideoTelemetryOverlay } from './VideoTelemetryOverlay';
import type { OverlayChannel } from '../lib/videoOverlay';

const channels: OverlayChannel[] = [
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

function renderOverlay(offsetSec: number) {
  const videoRef = createRef<HTMLVideoElement>();
  let current = 0;
  const utils = render(
    <div>
      <video ref={videoRef} />
      <VideoTelemetryOverlay
        videoRef={videoRef}
        channels={channels}
        offsetSec={offsetSec}
        sessionDurationSec={20}
        logStartMs={null}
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

  it('says when the frame is outside the log', () => {
    const { seekTo } = renderOverlay(10);
    seekTo(2);
    expect(screen.getByText('Outside the log')).toBeTruthy();
    expect(screen.getByLabelText('Coolant value').textContent).toBe('—');
  });
});
