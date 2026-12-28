'use strict';

/**
 * A 512-number face at unit length, as the face service makes them. The whole
 * part of `x` says who it is and the rest how it varies: 5 and 5.2 are 0.2
 * apart, while 5 and 6 are different people, at least 1 apart. The rest runs
 * from -0.3 up to 0.7, for up to 100,000 people.
 */
function faceVector(x) {
  const who = Math.floor(x + 0.3);
  const angle = 2 * Math.asin((x - who) / 2);
  const first = who % 512;
  const second = (first + 1 + Math.floor(who / 512)) % 512;
  const out = new Array(512).fill(0);
  out[first] = (Math.cos(angle) + Math.sin(angle)) / Math.SQRT2;
  out[second] = (Math.cos(angle) - Math.sin(angle)) / Math.SQRT2;
  return out;
}

module.exports = { faceVector };
