// One detached decoder per open video. Never seek the player or persist Vault
// pixels. Replacing the item drops both the decoder and its small frame cache.
/** @param {string} url @param {(frame: string) => void} show */
export function videoPreviews(url, show) {
  /** @type {Map<number, string>} */
  const cache = new Map();
  /** @type {HTMLVideoElement | undefined} */
  let decoder;
  /** @type {ReturnType<typeof setTimeout>} */
  let timer;

  function cancel() {
    clearTimeout(timer);
    if (decoder) decoder.onloadedmetadata = decoder.onseeked = null;
    show('');
  }

  /** @param {number} seconds */
  function preview(seconds) {
    cancel();
    const hit = cache.get(seconds);
    if (hit) return show(hit);
    timer = setTimeout(() => {
      if (!decoder || decoder.error) {
        decoder = document.createElement('video');
        decoder.preload = 'metadata';
        decoder.muted = true;
        decoder.src = url;
      }
      const video = decoder;
      const seek = () => {
        video.onseeked = () => {
          if (video.seeking || !video.videoWidth || !video.videoHeight) return;
          const canvas = document.createElement('canvas');
          const scale = Math.min(192 / video.videoWidth, 108 / video.videoHeight);
          canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
          canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
          const context = canvas.getContext('2d');
          if (!context) return;
          try {
            context.drawImage(video, 0, 0, canvas.width, canvas.height);
            const frame = canvas.toDataURL('image/jpeg', 0.75);
            const oldest = cache.keys().next().value;
            if (cache.size >= 48 && oldest !== undefined) cache.delete(oldest);
            cache.set(seconds, frame);
            show(frame);
          } catch {
            // A frame can be undecodable or cross-origin. Keep the timestamp.
            show('');
          }
        };
        video.currentTime = seconds;
      };
      if (video.readyState >= 1) seek();
      else video.onloadedmetadata = seek;
    }, 80);
  }

  return {
    preview,
    cancel,
    destroy() {
      cancel();
      cache.clear();
      decoder?.removeAttribute('src');
      decoder?.load();
    },
  };
}
