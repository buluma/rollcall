// Svelte action: muted preview while hovering a grid video, as the legacy
// grids did (common.js wireHoverPlay). Hover isn't a gesture browsers accept
// for sound, so previews stay muted. Skipped for reduced motion; the token
// stops a play() that settles after mouseleave from restarting a card the
// pointer has already left.
/** @param {HTMLVideoElement} video */
export function hoverPlay(video) {
  let token = 0;
  const enter = () => {
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
    const current = ++token;
    video.muted = true;
    video
      .play()
      ?.then?.(() => {
        if (current !== token) video.pause();
      })
      ?.catch?.(() => {
        // Not playable yet; keep the poster frame.
      });
  };
  const leave = () => {
    token++;
    video.pause();
    video.currentTime = 0;
  };
  video.addEventListener('mouseenter', enter);
  video.addEventListener('mouseleave', leave);
  return {
    destroy() {
      video.removeEventListener('mouseenter', enter);
      video.removeEventListener('mouseleave', leave);
    },
  };
}
