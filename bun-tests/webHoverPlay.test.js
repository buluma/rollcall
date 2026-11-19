import { afterEach, describe, expect, test } from 'bun:test';
import { hoverPlay } from '../web/src/lib/hover-play.js';

// Muted hover previews on grid videos (web/src/lib/hover-play.js). The
// reduced-motion case lives in a11yAudit.test.js.
const savedWindow = globalThis.window;

function fakeVideo() {
  const listeners = {};
  let settle;
  return {
    muted: false,
    paused: true,
    currentTime: 3,
    listeners,
    addEventListener: (type, listener) => (listeners[type] = listener),
    removeEventListener: (type, listener) => {
      if (listeners[type] === listener) delete listeners[type];
    },
    play() {
      this.paused = false;
      return new Promise((resolve) => (settle = resolve));
    },
    pause() {
      this.paused = true;
    },
    settlePlay: () => settle(),
  };
}

describe('hoverPlay', () => {
  afterEach(() => {
    globalThis.window = savedWindow;
  });

  test('mouseleave stops the preview and rewinds to the poster frame', () => {
    globalThis.window = { matchMedia: () => ({ matches: false }) };
    const video = fakeVideo();
    hoverPlay(video);
    video.listeners.mouseenter();
    video.listeners.mouseleave();
    expect(video.paused).toBe(true);
    expect(video.currentTime).toBe(0);
  });

  test('a play() that settles after mouseleave does not restart the card', async () => {
    globalThis.window = { matchMedia: () => ({ matches: false }) };
    const video = fakeVideo();
    hoverPlay(video);
    video.listeners.mouseenter();
    video.listeners.mouseleave();
    video.paused = false; // the browser started playback before the promise settled
    video.settlePlay();
    await Promise.resolve();
    await Promise.resolve();
    expect(video.paused).toBe(true);
  });

  test('destroy removes both listeners', () => {
    globalThis.window = { matchMedia: () => ({ matches: false }) };
    const video = fakeVideo();
    hoverPlay(video).destroy();
    expect(video.listeners).toEqual({});
  });
});
