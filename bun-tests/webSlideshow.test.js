import { describe, expect, test } from 'bun:test';
import { slideImageUrl, upcomingSlides } from '../web/src/lib/slideshow.js';

// Which slides the Slideshow loads ahead of time (web/src/lib/slideshow.js).
const files = ['a', 'b', 'c', 'd'].map((name) => ({
  url: `/media-files/${name}.jpg`,
  type: 'image',
}));

describe('upcomingSlides', () => {
  test('starts after the current slide', () => {
    expect(upcomingSlides(files, 0, 2)).toEqual([files[1], files[2]]);
  });

  test('wraps to the start, as playback does', () => {
    expect(upcomingSlides(files, 3, 2)).toEqual([files[0], files[1]]);
  });

  test('never repeats a slide or includes the current one', () => {
    expect(upcomingSlides(files, 1, 10)).toEqual([files[2], files[3], files[0]]);
    expect(upcomingSlides(files.slice(0, 1), 0, 2)).toEqual([]);
    expect(upcomingSlides([], 0, 2)).toEqual([]);
  });
});

test('slideImageUrl points at the thumbnail the slide shows', () => {
  expect(slideImageUrl(files[0])).toBe('/api/media/thumb/a.jpg');
});
