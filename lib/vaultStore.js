'use strict';

// Durable vault metadata is intentionally separate from rollcall-index.json:
// face embeddings and vault ownership/lifecycle state have different write
// patterns and should not be able to corrupt one another.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const config = require('./config');
const sqliteStore = require('./sqliteStore');

const DATA_DIR = config.DATA_DIR || path.join(process.cwd(), 'data');
const VAULT_FILE = path.join(DATA_DIR, 'vault.json');
const TRASH_DIR = path.join(DATA_DIR, '.vault-trash');
const VERSION = 1;

function emptyVault() {
  return { version: VERSION, items: {} };
}

function load() {
  const value = sqliteStore.importJson('vault', VAULT_FILE, null);
  return value?.version === VERSION && value.items && typeof value.items === 'object'
    ? value
    : emptyVault();
}

function save(value) {
  sqliteStore.set('vault', value);
}

function newId() {
  return `vault_${crypto.randomUUID()}`;
}

function relFromUrl(url) {
  if (typeof url !== 'string' || !url.startsWith('/media-files/')) return null;
  const encoded = url.slice('/media-files/'.length);
  const parts = encoded.split('/');
  try {
    const decoded = parts.map((part) => decodeURIComponent(part));
    if (!decoded.length || decoded.some((part) => !part || part === '..' || part.startsWith('.'))) {
      return null;
    }
    return decoded.join('/');
  } catch {
    return null;
  }
}

function findActiveByHash(sha256) {
  return (
    Object.values(load().items).find((item) => !item.deletedAt && item.sha256 === sha256) || null
  );
}

function findByRel(rel) {
  return Object.values(load().items).find((item) => item.storageName === rel) || null;
}

// Existing Vault entries may have been adopted using aliases or symlinks.
// Match the resolved file as well as its stored spelling, including hardlinks.
function findMediaItem(mediaRoot, rel, { activeOnly = false } = {}) {
  const root = path.resolve(mediaRoot);
  const target = path.resolve(root, rel);
  const items = Object.values(load().items).filter((item) => !activeOnly || !item.deletedAt);
  const exact = items.find((item) => path.resolve(root, item.storageName) === target);
  if (exact) return exact;
  let targetStat;
  try {
    targetStat = fs.statSync(target);
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
  }
  return (
    items.find((item) => {
      const source = path.resolve(root, item.storageName);
      if (!targetStat) return false;
      try {
        const sourceStat = fs.statSync(source);
        return sourceStat.dev === targetStat.dev && sourceStat.ino === targetStat.ino;
      } catch (error) {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
        throw error;
      }
    }) || null
  );
}

function createMediaItemLookup(mediaRoot, { activeOnly = false } = {}) {
  const root = path.resolve(mediaRoot);
  const items = Object.values(load().items).filter((item) => !activeOnly || !item.deletedAt);
  const exact = new Map();
  const byIdentity = new Map();
  let identityError = null;
  for (const item of items) {
    const source = path.resolve(root, item.storageName);
    if (!exact.has(source)) exact.set(source, item);
    try {
      const sourceStat = fs.statSync(source);
      const identity = `${sourceStat.dev}:${sourceStat.ino}`;
      if (!byIdentity.has(identity)) byIdentity.set(identity, item);
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') identityError ||= error;
    }
  }
  return (rel) => {
    const target = path.resolve(root, rel);
    const exactItem = exact.get(target);
    if (exactItem) return exactItem;
    let targetStat;
    try {
      targetStat = fs.statSync(target);
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
      throw error;
    }
    const item = byIdentity.get(`${targetStat.dev}:${targetStat.ino}`);
    if (item) return item;
    if (identityError) throw identityError;
    return null;
  };
}

// Adoption can have stored a noncanonical spelling, or a path through a
// symlink. Compare the actual source as well as its lexical path when a
// deletion selects the same file through its canonical media URL.
function findDeleteItems(mediaRoot, rel) {
  const root = path.resolve(mediaRoot);
  const target = path.resolve(root, rel);
  let realTarget = null;
  try {
    realTarget = fs.realpathSync(target);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  return Object.values(load().items).filter((item) => {
    if (item.deletedAt) return false;
    const source = path.resolve(root, item.storageName);
    if (source === target) return true;
    if (!realTarget) return false;
    try {
      return fs.realpathSync(source) === realTarget;
    } catch (err) {
      if (err.code === 'ENOENT') return false;
      throw err;
    }
  });
}

function findThumbnailMediaItem(mediaRoot, filename) {
  if (!/^grid-[a-f0-9]{40}\.jpg$/.test(filename)) return null;
  const root = path.resolve(mediaRoot);
  const hashFor = (rel) => `grid-${crypto.createHash('sha1').update(rel).digest('hex')}.jpg`;
  for (const item of Object.values(load().items)) {
    const stored = path.resolve(root, item.storageName);
    const storedRel = path.relative(root, stored);
    if (
      storedRel &&
      storedRel !== '..' &&
      !storedRel.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(storedRel) &&
      hashFor(storedRel.split(path.sep).join('/')) === filename
    ) {
      return item;
    }
    try {
      const real = fs.realpathSync(stored);
      const realRel = path.relative(fs.realpathSync(root), real);
      if (
        realRel &&
        realRel !== '..' &&
        !realRel.startsWith(`..${path.sep}`) &&
        !path.isAbsolute(realRel) &&
        hashFor(realRel.split(path.sep).join('/')) === filename
      ) {
        return item;
      }
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
    }
  }
  return null;
}

function createItem({ storageName, originalName, type, size, sha256, indexStatus = 'queued' }) {
  const vault = load();
  const item = {
    id: newId(),
    storageName,
    originalName,
    type,
    size,
    sha256,
    uploadedAt: Math.floor(Date.now() / 1000),
    deletedAt: null,
    indexStatus,
    indexError: null,
  };
  vault.items[item.id] = item;
  save(vault);
  return item;
}

function setIndexStatus(ids, status, error = null) {
  if (!ids.length) return;
  const vault = load();
  let changed = false;
  for (const id of ids) {
    const item = vault.items[id];
    if (!item || item.deletedAt) continue;
    item.indexStatus = status;
    item.indexError = error;
    changed = true;
  }
  if (changed) save(vault);
}

function removeItem(id) {
  const vault = load();
  if (!vault.items[id]) return;
  delete vault.items[id];
  save(vault);
}

function decorate(files) {
  const byRel = new Map(Object.values(load().items).map((item) => [item.storageName, item]));
  return files.map((file) => {
    const item = byRel.get(file.rel || relFromUrl(file.url));
    if (!item) return file;
    return {
      ...file,
      vaultId: item.id,
      originalName: item.originalName,
      sha256: item.sha256,
      uploadedAt: item.uploadedAt,
      indexStatus: item.indexStatus,
    };
  });
}

function list({ deleted = false } = {}) {
  return Object.values(load().items)
    .filter((item) => Boolean(item.deletedAt) === deleted)
    .sort((a, b) => (b.deletedAt || b.uploadedAt) - (a.deletedAt || a.uploadedAt));
}

function getPrivateStoragePaths(mediaRoot) {
  const root = path.resolve(mediaRoot);
  const paths = [];
  for (const item of Object.values(load().items)) {
    if (item.deletedAt) {
      if (item.trashName) paths.push(path.resolve(TRASH_DIR, item.trashName));
    } else if (item.storageName) {
      paths.push(path.resolve(root, item.storageName));
    }
  }
  return paths;
}

function publicItem(item) {
  if (!item) return null;
  const safeItem = { ...item };
  delete safeItem.storageName;
  delete safeItem.trashName;
  return safeItem;
}

function pruneDeleted({ cutoffSeconds, apply = false } = {}) {
  if (!Number.isFinite(cutoffSeconds)) throw new Error('cutoffSeconds must be finite');
  const candidates = list({ deleted: true })
    .filter((item) => item.deletedAt <= cutoffSeconds)
    .map((item) => {
      const trashPath = item.trashName ? path.join(TRASH_DIR, item.trashName) : null;
      return {
        item: publicItem(item),
        available: Boolean(trashPath && fs.existsSync(trashPath)),
        trashPath,
      };
    });

  if (!apply) return { candidates, removed: [] };

  const removable = candidates.filter((candidate) => candidate.available);
  for (const candidate of removable) fs.rmSync(candidate.trashPath, { force: true });
  if (removable.length) {
    const vault = load();
    for (const candidate of removable) delete vault.items[candidate.item.id];
    save(vault);
  }
  return { candidates, removed: removable.map((candidate) => candidate.item) };
}

function prepareDelete(mediaRoot, url, selectedItem) {
  const rel = relFromUrl(url);
  const item = selectedItem || (rel ? findByRel(rel) : null);
  if (!item || item.deletedAt) return null;
  const source = path.resolve(mediaRoot, item.storageName);
  const root = path.resolve(mediaRoot) + path.sep;
  if (!source.startsWith(root) || !fs.existsSync(source)) {
    throw new Error('vault media file is missing');
  }
  fs.mkdirSync(TRASH_DIR, { recursive: true, mode: 0o700 });
  const trashName = `${item.id}-${path.basename(item.storageName)}`;
  const trashPath = path.join(TRASH_DIR, trashName);
  fs.copyFileSync(source, trashPath);
  fs.chmodSync(trashPath, 0o600);
  const prepared = { item, rel, trashName, trashPath, source };
  // Record the recovery copy before unlinking. If the index write fails or
  // the process stops after unlink, the Vault can still discover the copy.
  completeDelete(prepared);
  return prepared;
}

function completeDelete(prepared) {
  const vault = load();
  const item = vault.items[prepared.item.id];
  if (!item) return;
  item.deletedAt = Math.floor(Date.now() / 1000);
  item.trashName = prepared.trashName;
  item.indexStatus = 'deleted';
  item.indexError = null;
  save(vault);
}

function abortDelete(prepared) {
  if (!prepared?.trashPath) return;
  // A failed delete may already have removed the original. Keep the copy
  // and register it for restoration if the source is definitely gone.
  try {
    fs.statSync(prepared.source);
  } catch (err) {
    if (err.code === 'ENOENT') completeDelete(prepared);
    return;
  }
  const vault = load();
  const item = vault.items[prepared.item.id];
  if (!item) return;
  item.deletedAt = prepared.item.deletedAt;
  item.trashName = prepared.item.trashName;
  item.indexStatus = prepared.item.indexStatus;
  item.indexError = prepared.item.indexError;
  save(vault);
  fs.rmSync(prepared.trashPath, { force: true });
}

function restore(mediaRoot, id) {
  const vault = load();
  const item = vault.items[id];
  if (!item || !item.deletedAt || !item.trashName) return null;
  const source = path.join(TRASH_DIR, item.trashName);
  const destination = path.resolve(mediaRoot, item.storageName);
  const root = path.resolve(mediaRoot) + path.sep;
  if (!destination.startsWith(root) || !fs.existsSync(source))
    throw new Error('deleted vault item is unavailable');
  if (fs.existsSync(destination)) throw new Error('a file with this vault name already exists');
  fs.copyFileSync(source, destination);
  fs.chmodSync(destination, 0o600);
  fs.rmSync(source, { force: true });
  item.deletedAt = null;
  item.trashName = null;
  item.indexStatus = 'queued';
  item.indexError = null;
  save(vault);
  return item;
}

module.exports = {
  decorate,
  findActiveByHash,
  findByRel,
  findMediaItem,
  createMediaItemLookup,
  findDeleteItems,
  findThumbnailMediaItem,
  createItem,
  removeItem,
  setIndexStatus,
  list,
  getPrivateStoragePaths,
  prepareDelete,
  completeDelete,
  abortDelete,
  publicItem,
  pruneDeleted,
  restore,
  relFromUrl,
};
