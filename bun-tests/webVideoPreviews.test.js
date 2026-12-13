import { afterEach, beforeEach, describe, expect, jest, mock, test } from 'bun:test';
import { videoPreviews } from '../web/src/lib/video-previews.js';

// Hover frames for the video timeline (web/src/lib/video-previews.js): one
// detached decoder per open video and a small per-video frame cache.
const savedDocument = globalThis.document;
let decoders;

function fakeVideo() {
  return {
    readyState: 0,
    error: null,
    seeking: false,
    videoWidth: 0,
    videoHeight: 0,
    currentTime: 0,
    onloadedmetadata: null,
    onseeked: null,
    removeAttribute: mock(function (name) {
      delete this[name];
    }),
    load: mock(),
  };
}

function fakeCanvas() {
  const canvas = {
    width: 0,
    height: 0,
    getContext: () => ({ drawImage: () => {} }),
    toDataURL: () => `frame-${canvas.drawnAt}`,
  };
  return canvas;
}

// The browser finishing a seek: the decoder now has a decodable frame.
function seeked(video) {
  video.seeking = false;
  video.videoWidth = 320;
  video.videoHeight = 180;
  video.onseeked?.();
}

beforeEach(() => {
  jest.useFakeTimers();
  decoders = [];
  globalThis.document = {
    createElement: (tag) => {
      if (tag === 'video') {
        const video = fakeVideo();
        decoders.push(video);
        return video;
      }
      const canvas = fakeCanvas();
      // Label each frame with the decoder time it was drawn from.
      canvas.drawnAt = decoders.at(-1).currentTime;
      return canvas;
    },
  };
});

afterEach(() => {
  jest.useRealTimers();
  globalThis.document = savedDocument;
});

// Hover a time and let a ready decoder seek and draw it.
function capture(previews, seconds) {
  previews.preview(seconds);
  jest.advanceTimersByTime(80);
  const decoder = decoders.at(-1);
  if (decoder.readyState < 1) {
    decoder.readyState = 1;
    decoder.onloadedmetadata();
  }
  seeked(decoder);
}

describe('videoPreviews', () => {
  test('waits for metadata before seeking, then shows and caches the frame', () => {
    const show = mock();
    const previews = videoPreviews('/media-files/clip.mp4', show);
    previews.preview(3);
    expect(decoders).toHaveLength(0);
    jest.advanceTimersByTime(80);
    const [decoder] = decoders;
    expect(decoder).toMatchObject({
      src: '/media-files/clip.mp4',
      preload: 'metadata',
      muted: true,
    });
    expect(decoder.currentTime).toBe(0);
    decoder.readyState = 1;
    decoder.onloadedmetadata();
    expect(decoder.currentTime).toBe(3);
    seeked(decoder);
    expect(show).toHaveBeenLastCalledWith('frame-3');

    show.mockClear();
    previews.preview(3);
    expect(show.mock.calls).toEqual([[''], ['frame-3']]);
    previews.destroy();
  });

  test('keeps at most 48 frames, evicting the oldest first', () => {
    const show = mock();
    const previews = videoPreviews('/media-files/clip.mp4', show);
    for (let seconds = 0; seconds <= 48; seconds += 1) capture(previews, seconds);
    expect(decoders).toHaveLength(1);

    for (let seconds = 1; seconds <= 48; seconds += 1) {
      show.mockClear();
      previews.preview(seconds);
      expect(show).toHaveBeenLastCalledWith(`frame-${seconds}`);
    }
    show.mockClear();
    previews.preview(0);
    expect(show.mock.calls).toEqual([['']]);
    previews.destroy();
  });

  test('cancel before the delay elapses never creates a decoder', () => {
    const show = mock();
    const previews = videoPreviews('/media-files/clip.mp4', show);
    previews.preview(5);
    previews.cancel();
    jest.advanceTimersByTime(1000);
    expect(decoders).toHaveLength(0);
    expect(show.mock.calls).toEqual([[''], ['']]);
  });

  test('cancel during a pending metadata load drops the seek', () => {
    const show = mock();
    const previews = videoPreviews('/media-files/clip.mp4', show);
    previews.preview(5);
    jest.advanceTimersByTime(80);
    const [decoder] = decoders;
    expect(decoder.onloadedmetadata).toBeFunction();
    previews.cancel();
    expect(decoder.onloadedmetadata).toBeNull();
    decoder.readyState = 1;
    decoder.onloadedmetadata?.();
    expect(decoder.currentTime).toBe(0);
    expect(show).not.toHaveBeenCalledWith(expect.stringMatching(/^frame-/));
  });

  test('a seeked event after cancel is ignored and caches nothing', () => {
    const show = mock();
    const previews = videoPreviews('/media-files/clip.mp4', show);
    previews.preview(5);
    jest.advanceTimersByTime(80);
    const [decoder] = decoders;
    decoder.readyState = 1;
    decoder.onloadedmetadata();
    expect(decoder.onseeked).toBeFunction();
    previews.cancel();
    expect(decoder.onseeked).toBeNull();
    seeked(decoder);
    expect(show).not.toHaveBeenCalledWith(expect.stringMatching(/^frame-/));

    show.mockClear();
    previews.preview(5);
    expect(show.mock.calls).toEqual([['']]);
    previews.destroy();
  });

  test('recreates the decoder once it has an error, and reuses a healthy one', () => {
    const previews = videoPreviews('/media-files/clip.mp4', mock());
    capture(previews, 1);
    capture(previews, 2);
    expect(decoders).toHaveLength(1);

    decoders[0].error = { code: 4 };
    previews.preview(3);
    jest.advanceTimersByTime(80);
    expect(decoders).toHaveLength(2);
    expect(decoders[1].src).toBe('/media-files/clip.mp4');
    expect(decoders[0].onloadedmetadata).toBeNull();
    expect(decoders[1].onloadedmetadata).toBeFunction();
    previews.destroy();
  });

  test('destroy cancels, clears the cache and releases the decoder', () => {
    const show = mock();
    const previews = videoPreviews('/media-files/clip.mp4', show);
    capture(previews, 2);
    const [decoder] = decoders;
    previews.preview(7);
    show.mockClear();

    previews.destroy();
    expect(show.mock.calls).toEqual([['']]);
    expect(decoder.removeAttribute).toHaveBeenCalledWith('src');
    expect(decoder.src).toBeUndefined();
    expect(decoder.load).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(1000);
    expect(decoder.currentTime).toBe(2);

    show.mockClear();
    previews.preview(2);
    expect(show.mock.calls).toEqual([['']]);
  });

  test('destroy before any preview has no decoder to release', () => {
    const show = mock();
    videoPreviews('/media-files/clip.mp4', show).destroy();
    expect(decoders).toHaveLength(0);
    expect(show.mock.calls).toEqual([['']]);
  });
});
