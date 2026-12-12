import { describe, expect, it } from 'vitest';
import { formatClockAtVideoStart, offsetForClockAtVideoStart, parseClockTime } from './videoClock';

// Local time, so the tests read the same in any time zone.
const logStart = new Date(2026, 11, 5, 17, 59, 52).getTime();

describe('parseClockTime', () => {
  it('reads 12- and 24-hour times, with or without seconds', () => {
    expect(parseClockTime('6:03:04')).toEqual({ hours: 6, minutes: 3, seconds: 4, meridiem: null });
    expect(parseClockTime('18:03')).toEqual({ hours: 18, minutes: 3, seconds: 0, meridiem: null });
    expect(parseClockTime('6:03:04.5 PM')).toEqual({ hours: 6, minutes: 3, seconds: 4.5, meridiem: 'pm' });
    expect(parseClockTime('6:03pm')).toEqual({ hours: 6, minutes: 3, seconds: 0, meridiem: 'pm' });
    expect(parseClockTime('6:03 a.m.')).toEqual({ hours: 6, minutes: 3, seconds: 0, meridiem: 'am' });
  });

  it('rejects text that is not a clock time', () => {
    for (const text of ['', '6', '1:53:', '6:60', '6:03:61', '24:00', '13:00 PM', '0:30 AM', 'noon']) {
      expect(parseClockTime(text)).toBeNull();
    }
  });
});

describe('offsetForClockAtVideoStart', () => {
  it('puts video 0:00 at the typed time on the log day', () => {
    // Camera started 3:12 after the logger.
    expect(offsetForClockAtVideoStart('6:03:04 PM', logStart)).toBe(-192);
    expect(offsetForClockAtVideoStart('18:03:04', logStart)).toBe(-192);
  });

  it('picks the AM/PM reading closest to the log start', () => {
    expect(offsetForClockAtVideoStart('6:03:04', logStart)).toBe(-192);
    expect(offsetForClockAtVideoStart('5:58:52', logStart)).toBe(60);
  });

  it('honors an explicit AM even when it is far from the log', () => {
    expect(offsetForClockAtVideoStart('6:03:04 AM', logStart)).toBe(-192 + 12 * 3600);
  });

  it('crosses midnight to the nearest day', () => {
    const lateLog = new Date(2026, 11, 5, 23, 58, 0).getTime();
    expect(offsetForClockAtVideoStart('12:01:00 AM', lateLog)).toBe(-180);
  });

  it('is null for text that is not a time', () => {
    expect(offsetForClockAtVideoStart('3 min', logStart)).toBeNull();
  });
});

describe('formatClockAtVideoStart', () => {
  it('shows the clock time of video 0:00', () => {
    expect(formatClockAtVideoStart(-113, logStart)).toBe('6:01:45 PM');
    expect(formatClockAtVideoStart(0, logStart)).toBe('5:59:52 PM');
    expect(formatClockAtVideoStart(-113.3, logStart)).toBe('6:01:45.3 PM');
  });

  it('round-trips through the parser', () => {
    for (const offset of [-113, -192.5, 60, 0]) {
      const text = formatClockAtVideoStart(offset, logStart);
      expect(offsetForClockAtVideoStart(text, logStart)).toBeCloseTo(offset, 5);
    }
  });
});
