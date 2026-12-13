'use strict';

const fs = require('node:fs');

// Both yt-dlp (--no-part) and streamed HTTP transfers write directly to the
// observed file. Measure growth without exposing paths or starting extra I/O per chunk.
function measureTransfer(progress) {
  let timer;
  let speed = 0;
  function report(value) {
    progress.bytesPerSecond = (progress.bytesPerSecond || 0) - speed + value;
    speed = value;
  }
  function stop() {
    clearInterval(timer);
    report(0);
  }
  function watch(file) {
    stop();
    let bytes = 0;
    let time = Date.now();
    timer = setInterval(() => {
      let size;
      try {
        size = fs.statSync(file, { throwIfNoEntry: false })?.size || 0;
      } catch {
        // A missing or inaccessible sample must not abort the transfer.
        stop();
        return;
      }
      const now = Date.now();
      report(Math.round((Math.max(0, size - bytes) * 1000) / Math.max(1, now - time)));
      bytes = size;
      time = now;
    }, 500);
  }
  return { watch, stop };
}
module.exports = { measureTransfer };
