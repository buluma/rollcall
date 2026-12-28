// Which slides the Slideshow loads ahead of time. No Svelte imports, so the
// root test suite can load it.

/**
 * One entry of GET /api/media/slideshow. Captions come separately, from
 * fetchMediaDetails(), as each slide gets near.
 * @typedef {object} Slide
 * @property {string} url
 * @property {'image' | 'video'} type
 * @property {string} [person] The author's handle, else their name.
 */

/**
 * The next `count` slides after `index`, wrapping to the start as playback
 * does. A short list gives fewer rather than repeating a slide.
 * @template T
 * @param {T[]} slides
 * @param {number} index
 * @param {number} count
 * @returns {T[]}
 */
export function upcomingSlides(slides, index, count) {
  const length = Math.max(0, Math.min(count, slides.length - 1));
  return Array.from({ length }, (_, i) => slides[(index + 1 + i) % slides.length]);
}

/** @param {{url: string}} slide */
export function slideImageUrl(slide) {
  return slide.url.replace(/^\/media-files\//, '/api/media/thumb/');
}
