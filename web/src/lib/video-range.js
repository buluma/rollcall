// Opens a video at a start time and stops it at an end time, for viewer
// items that point at a moment inside a clip (an OCR hit, an album range).
// Kept free of Svelte imports so the root test suite can load it.
//
// Seeking waits for metadata, since setting currentTime before the duration
// is known is ignored by some browsers. The end time pauses playback once and
// then lets go, so the viewer's own controls can play past it; `onEnd` runs
// right after that pause (a moment album playing through moves on to its
// next moment).

const HAVE_METADATA = 1;

/** @param {unknown} value */
function seconds(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

/**
 * @param {HTMLVideoElement} video
 * @param {{startTime?: unknown, endTime?: unknown}} [range]
 * @param {() => void} [onEnd]
 */
export function videoRange(video, range = {}, onEnd) {
  const start = seconds(range.startTime);
  const rawEnd = seconds(range.endTime);
  const end = rawEnd != null && rawEnd > (start ?? 0) ? rawEnd : null;
  const seek = () => {
    video.removeEventListener('loadedmetadata', seek);
    // A start beyond the clip (a stale record) plays from the beginning instead.
    if (start != null && !(video.duration <= start)) video.currentTime = start;
  };
  const stop = () => {
    if (end == null || video.currentTime < end) return;
    video.removeEventListener('timeupdate', stop);
    video.pause();
    onEnd?.();
  };
  if (start != null) {
    if (video.readyState >= HAVE_METADATA) seek();
    else video.addEventListener('loadedmetadata', seek);
  }
  if (end != null) video.addEventListener('timeupdate', stop);
  return {
    destroy() {
      video.removeEventListener('loadedmetadata', seek);
      video.removeEventListener('timeupdate', stop);
    },
  };
}
