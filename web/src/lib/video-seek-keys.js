// Keys that move through a video, as on YouTube. Playback carries on as it was.
// Kept free of Svelte imports so the root test suite can load it.

const ARROW_STEP_SECONDS = 5;

/**
 * Ctrl/Cmd/Alt combinations belong to the browser (switching tabs, going back),
 * and the duration is NaN until metadata loads.
 * @param {KeyboardEvent} event
 * @param {HTMLVideoElement | null | undefined} video
 * @returns {video is HTMLVideoElement}
 */
function canSeek(event, video) {
  if (event.metaKey || event.ctrlKey || event.altKey) return false;
  return Boolean(video) && Number.isFinite(video?.duration) && Number(video?.duration) > 0;
}

/**
 * Number keys jump in tenths: 0 is the start, 5 the middle, 9 the 90% mark.
 * @param {KeyboardEvent} event
 * @param {HTMLVideoElement | null | undefined} video
 * @returns {boolean} whether the key moved the video
 */
export function seekByDigit(event, video) {
  if (!/^[0-9]$/.test(event.key) || !canSeek(event, video)) return false;
  video.currentTime = (video.duration * Number(event.key)) / 10;
  return true;
}

/**
 * Left and right arrows step back and forward a few seconds.
 * @param {KeyboardEvent} event
 * @param {HTMLVideoElement | null | undefined} video
 * @returns {boolean} whether the key moved the video
 */
export function seekByArrow(event, video) {
  const direction = { ArrowLeft: -1, ArrowRight: 1 }[event.key];
  if (!direction || !canSeek(event, video)) return false;
  const target = video.currentTime + direction * ARROW_STEP_SECONDS;
  video.currentTime = Math.min(video.duration, Math.max(0, target));
  return true;
}
