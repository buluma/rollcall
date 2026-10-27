'use strict';

const fs = require('node:fs');
const path = require('node:path');

function insideRoot(root, candidate) {
  const relative = path.relative(root, candidate);
  return (
    Boolean(relative) &&
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

// Resolve a request once, before either Vault authorization or file access.
// Route parameters are already decoded by Express and the Bun router.
function resolveMediaPath(root, input, { decoded = false } = {}) {
  if (typeof input !== 'string') return null;
  let relative = input.startsWith('/') ? input.slice(1) : input;
  try {
    if (!decoded) relative = decodeURIComponent(relative);
  } catch {
    return null;
  }
  const parts = relative.split('/');
  if (parts.some((part) => !part || part.startsWith('.') || /[\\\0]/.test(part))) return null;
  const base = path.resolve(root);
  const candidate = path.resolve(base, ...parts);
  if (!insideRoot(base, candidate)) return null;
  let actual = candidate;
  let exists = false;
  try {
    const realBase = fs.realpathSync(base);
    actual = fs.realpathSync(candidate);
    if (!insideRoot(realBase, actual)) return null;
    if (!fs.statSync(actual).isFile()) return null;
    relative = path.relative(realBase, actual).split(path.sep).join('/');
    exists = true;
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
    relative = parts.join('/');
  }
  return {
    rel: relative,
    absolute: actual,
    exists,
    url: `/media-files/${relative.split('/').map(encodeURIComponent).join('/')}`,
  };
}

module.exports = { resolveMediaPath };
