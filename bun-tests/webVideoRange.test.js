import { describe, expect, mock, test } from 'bun:test';
import { videoRange } from '../web/src/lib/video-range.js';

// Opening a video at a start time and stopping at an end time
// (web/src/lib/video-range.js), used by the media viewer's playback action.
function fakeVideo({ readyState = 0, duration = Number.NaN } = {}) {
  const listeners = {};
  return {
    readyState,
    duration,
    currentTime: 0,
    paused: false,
    listeners,
    addEventListener: (type, listener) => (listeners[type] = listener),
    removeEventListener: (type, listener) => {
      if (listeners[type] === listener) delete listeners[type];
    },
    pause() {
      this.paused = true;
    },
  };
}

describe('videoRange', () => {
  test('seeks to the start once metadata loads', () => {
    const video = fakeVideo();
    videoRange(video, { startTime: 12.5 });
    expect(video.currentTime).toBe(0);
    video.duration = 30;
    video.readyState = 1;
    video.listeners.loadedmetadata();
    expect(video.currentTime).toBe(12.5);
    expect(video.listeners.loadedmetadata).toBeUndefined();
  });

  test('seeks straight away when metadata is already loaded', () => {
    const video = fakeVideo({ readyState: 1, duration: 30 });
    videoRange(video, { startTime: 4 });
    expect(video.currentTime).toBe(4);
  });

  test('a start past the end of the clip is ignored', () => {
    const video = fakeVideo({ readyState: 1, duration: 10 });
    videoRange(video, { startTime: 12 });
    expect(video.currentTime).toBe(0);
  });

  test('a missing, zero, negative or non-numeric start does nothing', () => {
    for (const startTime of [undefined, null, 0, -3, Number.NaN, '7']) {
      const video = fakeVideo({ readyState: 1, duration: 30 });
      videoRange(video, { startTime });
      expect(video.currentTime).toBe(0);
      expect(Object.keys(video.listeners)).toEqual([]);
    }
  });

  test('pauses once playback reaches the end time, then lets it play on', () => {
    const video = fakeVideo({ readyState: 1, duration: 30 });
    videoRange(video, { startTime: 2, endTime: 5 });
    video.currentTime = 4.9;
    video.listeners.timeupdate();
    expect(video.paused).toBe(false);
    video.currentTime = 5;
    video.listeners.timeupdate();
    expect(video.paused).toBe(true);
    expect(video.listeners.timeupdate).toBeUndefined();
  });

  test('reaching the end time calls onEnd once, after pausing (album play-through)', () => {
    const video = fakeVideo({ readyState: 1, duration: 30 });
    const onEnd = mock(() => expect(video.paused).toBe(true));
    videoRange(video, { startTime: 2, endTime: 5 }, onEnd);
    video.currentTime = 5.1;
    video.listeners.timeupdate();
    expect(onEnd).toHaveBeenCalledTimes(1);
    expect(video.listeners.timeupdate).toBeUndefined();
  });

  test('an end time at or before the start is ignored', () => {
    const video = fakeVideo({ readyState: 1, duration: 30 });
    videoRange(video, { startTime: 5, endTime: 5 });
    expect(video.listeners.timeupdate).toBeUndefined();
  });

  test('an end time works without a start time', () => {
    const video = fakeVideo({ readyState: 1, duration: 30 });
    videoRange(video, { endTime: 3 });
    video.currentTime = 3.2;
    video.listeners.timeupdate();
    expect(video.paused).toBe(true);
  });

  test('destroy removes pending listeners', () => {
    const video = fakeVideo();
    const range = videoRange(video, { startTime: 2, endTime: 5 });
    range.destroy();
    expect(Object.keys(video.listeners)).toEqual([]);
  });
});
