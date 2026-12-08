'use strict';

// The sound a TikTok post uses (Sound Trails, RC-75), normalized from the
// three shapes the resolvers see: tikwm's `music_info`, the TikTok app API's
// aweme `music` (snake_case, `is_original`) and TikTok web's item `music`
// (`authorName`). Only what grouping and display need is kept.
//
// Sound ids are 64-bit: as JSON numbers they lose precision, so the string
// forms (`id_str`, `mid`, or a string `id`) win over a numeric `id`.

const MAX_TEXT = 200;

function text(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, MAX_TEXT) : null;
}

function soundId(raw) {
  for (const value of [raw.id_str, raw.mid, raw.id]) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  if (Number.isSafeInteger(raw.id) && raw.id > 0) return String(raw.id);
  return null;
}

/** @returns {{id: string, title: string | null, author: string | null, original: boolean | null} | null} */
function normalizeMusic(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = soundId(raw);
  if (!id) return null;
  const original = raw.original ?? raw.is_original;
  return {
    id,
    title: text(raw.title),
    author: text(raw.author ?? raw.authorName ?? raw.owner_nickname),
    original: typeof original === 'boolean' ? original : null,
  };
}

module.exports = { normalizeMusic };
