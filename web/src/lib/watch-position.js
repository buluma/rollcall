// Goes on with a video where it was left (RC-197), and remembers where that is.
// Kept free of Svelte imports so the root test suite can load it.
//
// Short clips are left alone: nobody needs to go on with one, and the library is
// full of them. Where a video counts as begun or finished is up to the server.

export const MIN_DURATION = 60;
/** Seconds between two saves while it plays, and how far in a video has begun. */
const STEP = 10;
const HAVE_METADATA = 1;

/**
 * @param {HTMLVideoElement} video
 * @param {object} deps
 * @param {() => Promise<number | null>} deps.load - where it was left, in seconds.
 * @param {(position: number, duration: number) => void} deps.save
 * @param {(position: number) => void} deps.onResume - once it goes on from there.
 */
export function rememberPosition(video, { load, save, onResume }) {
  let live = true;
  // Nothing is saved before it is known where the video was left: a few seconds
  // from the start would replace that.
  let ready = false;
  let resumed = false;
  let moved = false;
  /** @type {number | null} */
  let saved = null;

  async function start() {
    video.removeEventListener('loadedmetadata', start);
    // Also not for a stream, which has no end.
    if (!Number.isFinite(video.duration) || video.duration < MIN_DURATION) return;
    /** @type {number | null} */
    let position = null;
    try {
      position = await load();
    } catch {
      // Then it just starts from the beginning.
    }
    if (!live) return;
    // Someone who went elsewhere in the meantime is not taken away from there.
    if (position !== null && position < video.duration && !moved) {
      resumed = true;
      saved = position;
      video.currentTime = position;
      onResume(position);
    }
    ready = true;
  }

  function keep() {
    const position = video.currentTime;
    if (!live || !ready || position === saved) return;
    // Hardly begun, unless it was taken back to the start.
    if (position < STEP && !resumed) return;
    saved = position;
    save(position, video.duration);
  }
  const keepSometimes = () => {
    if (Math.abs(video.currentTime - (saved ?? 0)) >= STEP) keep();
  };
  const noteMove = () => {
    if (!ready) moved = true;
  };

  video.addEventListener('seeking', noteMove);
  video.addEventListener('timeupdate', keepSometimes);
  video.addEventListener('pause', keep);
  video.addEventListener('ended', keep);
  if (video.readyState >= HAVE_METADATA) void start();
  else video.addEventListener('loadedmetadata', start);

  return {
    /** For when the page may be gone in a moment. */
    keep,
    /** Call it while the video still has its source. */
    destroy() {
      keep();
      live = false;
      video.removeEventListener('loadedmetadata', start);
      video.removeEventListener('seeking', noteMove);
      video.removeEventListener('timeupdate', keepSometimes);
      video.removeEventListener('pause', keep);
      video.removeEventListener('ended', keep);
    },
  };
}
