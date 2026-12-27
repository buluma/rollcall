// Number keys jump through a video in tenths, as on YouTube: 0 is the start,
// 5 the middle, 9 the 90% mark. Playback carries on as it was.
// Kept free of Svelte imports so the root test suite can load it.
/**
 * @param {KeyboardEvent} event
 * @param {HTMLVideoElement | null | undefined} video
 * @returns {boolean} whether the key moved the video
 */
export function seekByDigit(event, video) {
  // Ctrl/Cmd/Alt + a number belongs to the browser (switching tabs).
  if (event.metaKey || event.ctrlKey || event.altKey || !/^[0-9]$/.test(event.key)) return false;
  // The duration is NaN until metadata loads.
  if (!video || !Number.isFinite(video.duration) || video.duration <= 0) return false;
  video.currentTime = (video.duration * Number(event.key)) / 10;
  return true;
}
