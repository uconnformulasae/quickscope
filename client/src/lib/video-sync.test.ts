// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import {
  alignOffsetSec, frameStepSec, isVideoFileName, pathForVideoFile, sessionTimeForVideo, videoTimeForSession,
} from './video-sync';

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
