import { describe, expect, it } from 'vitest';
import {
  applyOverlaySettings, dataRange, gaugeBounds, isDefaultSetting, ringFraction, sanitizeOverlaySetting, toneColor, toneFor,
  DEFAULT_OVERLAY_SETTING, TONE_COLORS, type OverlayChannelSetting,
} from './overlaySettings';
import type { OverlayChannel } from './videoOverlay';

const rpm: OverlayChannel = {
  id: 1,
  label: 'RPM',
  unit: 'rpm',
  color: '#f00',
  samples: [
    { timestamp: 0, value: 1200 },
    { timestamp: 1000, value: 11800 },
    { timestamp: 2000, value: 6000 },
  ],
};
const coolant: OverlayChannel = { ...rpm, id: 2, label: 'Coolant', unit: '°C', samples: [{ timestamp: 0, value: 80 }] };

describe('applyOverlaySettings', () => {
  it('shows every channel as a number under its own name by default', () => {
    const shown = applyOverlaySettings([rpm, coolant], {});
    expect(shown.map((c) => [c.label, c.style])).toEqual([['RPM', 'number'], ['Coolant', 'number']]);
  });

  it('shows the name you typed, keeping the channel name as the key', () => {
    const [shown] = applyOverlaySettings([rpm], { RPM: { ...DEFAULT_OVERLAY_SETTING, name: 'Engine' } });
    expect(shown.label).toBe('Engine');
    expect(shown.sourceName).toBe('RPM');
  });

  it('ignores a name that is only spaces', () => {
    const [shown] = applyOverlaySettings([rpm], { RPM: { ...DEFAULT_OVERLAY_SETTING, name: '   ' } });
    expect(shown.label).toBe('RPM');
  });

  it('runs a ring from the lowest to the highest value in the log', () => {
    const [shown] = applyOverlaySettings([rpm], { RPM: { ...DEFAULT_OVERLAY_SETTING, style: 'ring' } });
    expect(shown).toMatchObject({ style: 'ring', min: 1200, max: 11800 });
  });

  it('uses a typed bound in place of the data, one end at a time', () => {
    const [shown] = applyOverlaySettings([rpm], {
      RPM: { ...DEFAULT_OVERLAY_SETTING, style: 'ring', min: 0, max: null },
    });
    expect(shown).toMatchObject({ min: 0, max: 11800 });
  });

  it('leaves channels set to off out of the overlay', () => {
    const shown = applyOverlaySettings([rpm, coolant], { RPM: { ...DEFAULT_OVERLAY_SETTING, style: 'off' } });
    expect(shown.map((c) => c.label)).toEqual(['Coolant']);
  });
});

describe('ringFraction', () => {
  it('fills in proportion between the bounds', () => {
    expect(ringFraction(5000, 0, 10000)).toBe(0.5);
  });

  it('stops at empty or full outside the bounds', () => {
    expect(ringFraction(-5, 0, 10)).toBe(0);
    expect(ringFraction(15, 0, 10)).toBe(1);
  });

  it('is empty with no value, and all-or-nothing for a flat channel', () => {
    expect(ringFraction(null, 0, 10)).toBe(0);
    expect(ringFraction(80, 80, 80)).toBe(1);
    expect(ringFraction(79, 80, 80)).toBe(0);
  });
});

describe('dataRange', () => {
  it('skips values that are not numbers', () => {
    expect(dataRange([{ timestamp: 0, value: Number.NaN }, { timestamp: 1, value: 3 }, { timestamp: 2, value: -1 }]))
      .toEqual({ min: -1, max: 3 });
  });

  it('is null for a channel with no samples', () => {
    expect(dataRange([])).toBeNull();
  });
});

describe('sanitizeOverlaySetting', () => {
  it('falls back to defaults for anything malformed', () => {
    expect(sanitizeOverlaySetting(null)).toEqual(DEFAULT_OVERLAY_SETTING);
    expect(sanitizeOverlaySetting({ style: 'dial', name: 5, min: 'x', max: Infinity }))
      .toEqual(DEFAULT_OVERLAY_SETTING);
  });

  it('keeps valid fields', () => {
    expect(sanitizeOverlaySetting({
      style: 'ring', name: 'Engine', min: 0, max: 16000, warn: 12000, crit: 13500, showPeak: true, color: '#D97706',
    })).toEqual({
      style: 'ring', name: 'Engine', min: 0, max: 16000, warn: 12000, crit: 13500, showPeak: true, color: '#d97706',
    });
  });

  it('drops a color that is not #rrggbb', () => {
    expect(sanitizeOverlaySetting({ color: 'red' }).color).toBeNull();
    expect(sanitizeOverlaySetting({ color: 'url(javascript:x)' }).color).toBeNull();
  });

  it('fills fields saved by older builds with defaults', () => {
    expect(sanitizeOverlaySetting({ style: 'ring', name: 'Engine', min: 0, max: 16000 }))
      .toEqual({ ...DEFAULT_OVERLAY_SETTING, style: 'ring', name: 'Engine', min: 0, max: 16000 });
  });
});

describe('isDefaultSetting', () => {
  it('is true only when nothing was changed', () => {
    expect(isDefaultSetting(DEFAULT_OVERLAY_SETTING)).toBe(true);
    expect(isDefaultSetting({ ...DEFAULT_OVERLAY_SETTING, showPeak: true })).toBe(false);
  });
});

describe('toneFor', () => {
  it('turns amber at the warning level and red at the critical level', () => {
    expect(toneFor(10, 12, 14)).toBe('normal');
    expect(toneFor(12, 12, 14)).toBe('warn');
    expect(toneFor(15, 12, 14)).toBe('crit');
    expect(toneFor(null, 12, 14)).toBe('normal');
  });

  it('works with only one level set', () => {
    expect(toneFor(20, null, 14)).toBe('crit');
    expect(toneFor(20, 12, null)).toBe('warn');
  });

  it('keeps the channel color when normal', () => {
    expect(toneColor('normal', '#123')).toBe('#123');
    expect(toneColor('crit', '#123')).toBe(TONE_COLORS.crit);
  });
});

describe('gaugeBounds', () => {
  const samples = [{ timestamp: 0, value: -20 }, { timestamp: 1, value: 50 }];

  it('makes a center-zero bar symmetric about zero', () => {
    expect(gaugeBounds('center', samples, { min: null, max: null })).toEqual({ min: -50, max: 50 });
  });

  it('follows the data for other drawn styles, with typed bounds winning', () => {
    expect(gaugeBounds('bar', samples, { min: null, max: 100 })).toEqual({ min: -20, max: 100 });
  });

  it('does not scan the data for a plain number', () => {
    expect(gaugeBounds('number', samples, { min: null, max: null })).toEqual({ min: 0, max: 0 });
  });
});

describe('applyOverlaySettings color', () => {
  it('uses the video color when set, without touching the chart channel', () => {
    const [shown] = applyOverlaySettings([rpm], { RPM: { ...DEFAULT_OVERLAY_SETTING, color: '#00aaff' } });

    expect(shown.color).toBe('#00aaff');
    expect(rpm.color).toBe('#f00');
  });

  it('falls back to the chart color', () => {
    expect(applyOverlaySettings([rpm], {})[0].color).toBe('#f00');
  });
});

describe('applyOverlaySettings peak', () => {
  it('only marks the peak on styles that can show it', () => {
    const shown = (style: OverlayChannelSetting['style']) =>
      applyOverlaySettings([rpm], { RPM: { ...DEFAULT_OVERLAY_SETTING, style, showPeak: true } })[0].showPeak;

    expect(shown('bar')).toBe(true);
    expect(shown('spark')).toBe(false);
  });
});
