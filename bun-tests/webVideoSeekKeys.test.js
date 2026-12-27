import { describe, expect, test } from 'bun:test';
import { seekByDigit } from '../web/src/lib/video-seek-keys.js';

// Number keys jump through a video in tenths (web/src/lib/video-seek-keys.js),
// used by the media viewer and the slideshow.
const press = (key, extra = {}) => ({ key, ...extra });

describe('seekByDigit', () => {
  test('0-9 jump to that tenth of the video', () => {
    for (let digit = 0; digit <= 9; digit++) {
      const video = { duration: 200, currentTime: 77 };
      expect(seekByDigit(press(String(digit)), video)).toBe(true);
      expect(video.currentTime).toBe(digit * 20);
    }
  });

  test('leaves other keys alone', () => {
    for (const key of ['k', ' ', 'ArrowLeft', 'F5', '10', '%', '']) {
      const video = { duration: 200, currentTime: 77 };
      expect(seekByDigit(press(key), video)).toBe(false);
      expect(video.currentTime).toBe(77);
    }
  });

  test('leaves browser shortcuts such as Cmd+1 alone', () => {
    for (const modifier of ['metaKey', 'ctrlKey', 'altKey']) {
      const video = { duration: 200, currentTime: 77 };
      expect(seekByDigit(press('5', { [modifier]: true }), video)).toBe(false);
      expect(video.currentTime).toBe(77);
    }
  });

  test('does nothing without a video or a known duration', () => {
    expect(seekByDigit(press('5'), null)).toBe(false);
    for (const duration of [Number.NaN, Number.POSITIVE_INFINITY, 0]) {
      const video = { duration, currentTime: 3 };
      expect(seekByDigit(press('5'), video)).toBe(false);
      expect(video.currentTime).toBe(3);
    }
  });
});
