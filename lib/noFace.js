'use strict';

// What a person without any face looks like (RC-202): if you have no face, you
// are an alien. lib/faceRoutes.js serves the picture under this url.
const NO_FACE_URL = '/api/media/no-face.svg';
const NO_FACE_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 320" role="img" aria-label="Alien">
<rect width="320" height="320" fill="#1d1f2b"/>
<g fill="#fff" opacity=".55"><circle cx="46" cy="58" r="3"/><circle cx="270" cy="44" r="4"/><circle cx="286" cy="150" r="2.5"/><circle cx="34" cy="186" r="2.5"/><circle cx="84" cy="28" r="2"/></g>
<path d="M76 320c4-46 36-66 84-66s80 20 84 66z" fill="#57a65a"/>
<path d="M160 50c62 0 98 40 98 90 0 62-58 126-98 126S62 202 62 140c0-50 36-90 98-90z" fill="#7ed07f"/>
<path d="M92 132c34-4 56 18 56 46-34 6-58-14-56-46zM228 132c-34-4-56 18-56 46 34 6 58-14 56-46z" fill="#12131a"/>
<g fill="#fff"><circle cx="110" cy="147" r="6"/><circle cx="210" cy="147" r="6"/></g>
<path d="M140 224q20 12 40 0" fill="none" stroke="#2f6e33" stroke-width="5" stroke-linecap="round"/>
</svg>`;

module.exports = { NO_FACE_URL, NO_FACE_SVG };
