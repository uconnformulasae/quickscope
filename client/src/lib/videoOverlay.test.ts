import { describe, expect, it } from 'vitest';
import {
  NO_VALUE, formatOverlayValue, isInsideLog, overlaySessionTime, overlayValueText, type OverlayChannel,
} from './videoOverlay';

const coolant: OverlayChannel = {
  id: 1,
  label: 'Coolant',
  unit: '°C',
  color: '#f00',
  samples: [
    { timestamp: 0, value: 80 },
    { timestamp: 10_000, value: 90 },
  ],
};

describe('video overlay values', () => {
  it('maps the video frame to session time through the offset', () => {
    // offset -113: the video starts 113 s into the log.
    expect(overlaySessionTime(0, -113)).toBe(113);
    expect(overlaySessionTime(10, 2)).toBe(8);
  });

  it('reads the interpolated value at the frame time', () => {
    expect(overlayValueText(coolant, 5, 60)).toBe('85.0');
    expect(overlayValueText(coolant, 10, 60)).toBe('90.0');
  });

  it('shows no value for frames before or after the log', () => {
    expect(isInsideLog(-0.5, 60)).toBe(false);
    expect(isInsideLog(61, 60)).toBe(false);
    expect(overlayValueText(coolant, -1, 60)).toBe(NO_VALUE);
    expect(overlayValueText(coolant, 61, 60)).toBe(NO_VALUE);
  });

  it('shows no value for a channel with no samples yet', () => {
    expect(overlayValueText({ ...coolant, samples: [] }, 5, 60)).toBe(NO_VALUE);
  });

  it('keeps fewer decimals for bigger numbers', () => {
    expect(formatOverlayValue(8123.4)).toBe('8123');
    expect(formatOverlayValue(87.26)).toBe('87.3');
    expect(formatOverlayValue(1.234)).toBe('1.23');
    expect(formatOverlayValue(-12.34)).toBe('-12.3');
    expect(formatOverlayValue(Number.NaN)).toBe(NO_VALUE);
  });
});
