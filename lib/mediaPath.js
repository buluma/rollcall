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

const DATA_FILES = new Set([
  'rollcall-index.json',
  'face-index.json',
  'media-meta.json',
  'excluded-video-ids.json',
  'vault.json',
  'dedup-hashes.json',
  'dedup-results.json',
]);
const DATA_DIRECTORIES = new Set([
  '.rollcall',
  '.faces',
  '.media-thumbs',
  '.vault-trash',
  'reconciliation-backups',
]);

function createPersistencePathGuard(mediaRoot, dataDir) {
  if (!mediaRoot || !dataDir) return () => false;
  const canonical = (directory) => {
    const resolved = path.resolve(directory);
    try {
      return fs.realpathSync(resolved);
    } catch {
      return resolved;
    }
  };
  const media = canonical(mediaRoot);
  const data = canonical(dataDir);
  const dataRelative = path.relative(media, data);
  const dataIsServed =
    dataRelative === '' ||
    (dataRelative !== '..' &&
      !dataRelative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(dataRelative));
  if (!dataIsServed) return () => false;

  return (candidate) => {
    const target = canonical(candidate);
    const relative = path.relative(data, target);
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative))
      return false;
    const parts = relative.split(path.sep);
    const basename = parts.at(-1) || '';
    if (DATA_FILES.has(relative) || DATA_DIRECTORIES.has(parts[0])) return true;
    if (basename.startsWith('rollcall.sqlite')) return true;
    return false;
  };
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

module.exports = { resolveMediaPath, createPersistencePathGuard };
