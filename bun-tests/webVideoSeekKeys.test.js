import { describe, expect, test } from 'bun:test';
import { seekByArrow, seekByDigit } from '../web/src/lib/video-seek-keys.js';

// Number keys jump through a video in tenths and arrow keys step 5 seconds
// (web/src/lib/video-seek-keys.js). The media viewer uses both, the slideshow
// only the numbers.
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

describe('seekByArrow', () => {
  test('steps 5 seconds back or forward', () => {
    const video = { duration: 60, currentTime: 30 };
    expect(seekByArrow(press('ArrowRight'), video)).toBe(true);
    expect(video.currentTime).toBe(35);
    expect(seekByArrow(press('ArrowLeft'), video)).toBe(true);
    expect(video.currentTime).toBe(30);
  });

  test('stops at the start and the end', () => {
    const video = { duration: 60, currentTime: 2 };
    seekByArrow(press('ArrowLeft'), video);
    expect(video.currentTime).toBe(0);
    video.currentTime = 58;
    seekByArrow(press('ArrowRight'), video);
    expect(video.currentTime).toBe(60);
  });

  test('leaves other keys and browser shortcuts such as Alt+Left alone', () => {
    const video = { duration: 60, currentTime: 30 };
    for (const key of ['ArrowUp', 'ArrowDown', 'n', 'p', '5']) {
      expect(seekByArrow(press(key), video)).toBe(false);
    }
    for (const modifier of ['metaKey', 'ctrlKey', 'altKey']) {
      expect(seekByArrow(press('ArrowLeft', { [modifier]: true }), video)).toBe(false);
    }
    expect(video.currentTime).toBe(30);
  });

  test('does nothing without a video or a known duration', () => {
    expect(seekByArrow(press('ArrowRight'), null)).toBe(false);
    const video = { duration: Number.NaN, currentTime: 0 };
    expect(seekByArrow(press('ArrowRight'), video)).toBe(false);
    expect(video.currentTime).toBe(0);
  });
});
