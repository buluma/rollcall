// Goes on with a video where it was left (RC-197), and remembers where that is.
// Kept free of Svelte imports so the root test suite can load it.
//
// Short clips always start from the beginning: nobody needs to go on with one,
// and the library is full of them. Only that one was watched is saved (RC-199),
// once. Where a video counts as begun or finished is up to the server.

export const MIN_DURATION = 60;
/** Seconds between two saves while it plays, and how far in a video has begun. */
const STEP = 10;
const HAVE_METADATA = 1;
/**
 * How much of a short clip may be left when it counts as watched: this share, and
 * no more seconds than that. The server has the same in lib/watchPositionStore.js.
 */
const SHORT_TAIL = 0.1;
const MAX_SHORT_TAIL = 5;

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
  // A short clip that was not watched yet since it was opened.
  let short = false;
  /** @type {number | null} */
  let saved = null;

  async function start() {
    video.removeEventListener('loadedmetadata', start);
    // Also not for a stream, which has no end.
    if (!Number.isFinite(video.duration)) return;
    if (video.duration < MIN_DURATION) {
      short = true;
      return;
    }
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
  const noteWatched = () => {
    const { currentTime, duration } = video;
    if (!short || duration - currentTime > Math.min(MAX_SHORT_TAIL, duration * SHORT_TAIL)) return;
    short = false;
    save(currentTime, duration);
  };
  const noteMove = () => {
    if (!ready) moved = true;
  };

  video.addEventListener('seeking', noteMove);
  video.addEventListener('timeupdate', keepSometimes);
  video.addEventListener('timeupdate', noteWatched);
  video.addEventListener('pause', keep);
  video.addEventListener('ended', keep);
  video.addEventListener('ended', noteWatched);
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
      video.removeEventListener('timeupdate', noteWatched);
      video.removeEventListener('pause', keep);
      video.removeEventListener('ended', keep);
      video.removeEventListener('ended', noteWatched);
    },
  };
}
