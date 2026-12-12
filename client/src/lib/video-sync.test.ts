// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import {
  alignOffsetSec, formatLogTime, frameStepSec, isVideoFileName, logTimeAtVideoStart,
  offsetForLogTimeAtVideoStart, parseLogTime, pathForVideoFile, sessionTimeForVideo, videoTimeForSession,
} from './video-sync';

describe('log time at video start', () => {
  it('is the session time shown at video 0:00', () => {
    // Video 0:00 is 3 minutes into the log.
    const offset = offsetForLogTimeAtVideoStart(180);
    expect(sessionTimeForVideo(0, offset, 1000)).toBe(180);
    expect(logTimeAtVideoStart(offset)).toBe(180);
  });

  it('is negative when the camera started before the log', () => {
    const offset = offsetForLogTimeAtVideoStart(-5);
    expect(videoTimeForSession(0, offset, 60)).toBe(5);
  });
});

describe('formatLogTime', () => {
  it('writes minutes and seconds, with tenths only when needed', () => {
    expect(formatLogTime(180)).toBe('3:00');
    expect(formatLogTime(113.25)).toBe('1:53.3');
    expect(formatLogTime(0)).toBe('0:00');
    expect(formatLogTime(-5)).toBe('-0:05');
    expect(formatLogTime(3723)).toBe('1:02:03');
  });
});

describe('parseLogTime', () => {
  it('reads minutes:seconds, hours, and plain seconds', () => {
    expect(parseLogTime('3:00')).toBe(180);
    expect(parseLogTime(' 1:53.5 ')).toBe(113.5);
    expect(parseLogTime('1:02:03')).toBe(3723);
    expect(parseLogTime('180')).toBe(180);
    expect(parseLogTime('-0:05')).toBe(-5);
  });

  it('round-trips what formatLogTime writes', () => {
    for (const seconds of [0, 59.9, 180, -5, 3723.4]) {
      expect(parseLogTime(formatLogTime(seconds))).toBeCloseTo(seconds, 5);
    }
  });

  it('rejects text that is not a time', () => {
    expect(parseLogTime('')).toBeNull();
    expect(parseLogTime('3 min')).toBeNull();
    expect(parseLogTime('1:75')).toBeNull();
    expect(parseLogTime('1::00')).toBeNull();
  });
});

describe('frameStepSec', () => {
  it('is one frame at the chosen rate', () => {
    expect(frameStepSec(30)).toBeCloseTo(1 / 30);
    expect(frameStepSec(60)).toBeCloseTo(1 / 60);
  });

  it('falls back to 30 fps when the rate is unusable', () => {
    expect(frameStepSec(0)).toBeCloseTo(1 / 30);
    expect(frameStepSec(Number.NaN)).toBeCloseTo(1 / 30);
  });
});

describe('alignOffsetSec', () => {
  it('is how far the video is ahead of the session cursor', () => {
    expect(alignOffsetSec(12.5, 10)).toBe(2.5);
  });

  it('is negative when the camera started before the log', () => {
    expect(alignOffsetSec(5, 10)).toBe(-5);
  });
});

describe('videoTimeForSession', () => {
  it('seeks the video to session time plus the offset', () => {
    expect(videoTimeForSession(10, 2.5, 60)).toBe(12.5);
  });

  it('clamps before the start of the video', () => {
    expect(videoTimeForSession(1, -5, 60)).toBe(0);
  });

  it('clamps past the end of the video', () => {
    expect(videoTimeForSession(100, 2, 30)).toBe(30);
  });

  it('does not treat an unknown duration as a zero-length video', () => {
    expect(videoTimeForSession(4, 1, 0)).toBe(5);
    expect(videoTimeForSession(4, 1, null)).toBe(5);
  });
});

describe('isVideoFileName', () => {
  it('accepts the video types the backend will store', () => {
    expect(isVideoFileName('lap.MP4')).toBe(true);
    expect(isVideoFileName('clip.mkv')).toBe(true);
    expect(isVideoFileName('run.xrk')).toBe(false);
  });
});

describe('pathForVideoFile', () => {
  it('uses the Electron path when the bridge provides one', () => {
    const file = new File(['x'], 'lap.mp4');
    window.quickscope = { getPathForFile: () => 'D:\\videos\\lap.mp4' };
    expect(pathForVideoFile(file)).toBe('D:\\videos\\lap.mp4');
    delete window.quickscope;
  });

  it('returns null in a plain browser', () => {
    delete window.quickscope;
    expect(pathForVideoFile(new File(['x'], 'lap.mp4'))).toBeNull();
  });
});

describe('sessionTimeForVideo', () => {
  it('maps the playhead back onto the log', () => {
    expect(sessionTimeForVideo(12.5, 2.5, 60)).toBe(10);
  });

  it('clamps before the start of the log', () => {
    expect(sessionTimeForVideo(1, 5, 60)).toBe(0);
  });

  it('clamps past the end of the log', () => {
    expect(sessionTimeForVideo(40, 0, 30)).toBe(30);
  });
});
