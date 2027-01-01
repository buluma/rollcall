'use strict';

// Durable vault metadata is intentionally separate from rollcall-index.json:
// face embeddings and vault ownership/lifecycle state have different write
// patterns and should not be able to corrupt one another.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const config = require('./config');
const faceCorrections = require('./faceCorrections');
const logger = require('./logger');
const mediaMeta = require('./mediaMeta');
const { MEDIA_EXTS } = require('./mediaScanner');
const sqliteStore = require('./sqliteStore');
const thumbnailer = require('./thumbnailer');

const DATA_DIR = config.DATA_DIR || path.join(process.cwd(), 'data');
const VAULT_FILE = path.join(DATA_DIR, 'vault.json');
const TRASH_DIR = path.join(DATA_DIR, '.vault-trash');
// Beside the trash rather than with the other thumbnails, which are served
// without knowing about deleted files.
const TRASH_THUMBS_DIR = path.join(TRASH_DIR, 'thumbs');
const VERSION = 1;
const DAY = 24 * 60 * 60;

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

// A path that decodes to itself and has no part relFromUrl() refuses: letters,
// digits and _ - . ~ only, with no empty part or one starting with a dot.
const PLAIN_PATH = /^[\w-][\w.~-]*(?:\/[\w-][\w.~-]*)*$/;

function relFromUrl(url) {
  if (typeof url !== 'string' || !url.startsWith('/media-files/')) return null;
  const encoded = url.slice('/media-files/'.length);
  // Nearly every file in a real library, and library lists ask for them all.
  if (PLAIN_PATH.test(encoded)) return encoded;
  const parts = encoded.split('/');
  try {
    const decoded = parts.map((part) => decodeURIComponent(part));
    if (
      decoded.some(
        (part) =>
          !part ||
          part.startsWith('.') ||
          part.includes('/') ||
          part.includes('\\') ||
          part.includes('\0'),
      )
    ) {
      return null;
    }
    return decoded.join('/');
  } catch {
    return null;
  }
}

function findActiveByHash(sha256) {
  return (
    Object.values(load().items).find(
      (item) => !item.deletedAt && isMember(item) && item.sha256 === sha256,
    ) || null
  );
}

/** The contents that findActiveByHash() finds, for many files: reads the Vault once, as it is now. */
function activeHashes() {
  const items = Object.values(load().items);
  return new Set(
    items.filter((item) => !item.deletedAt && isMember(item)).map(({ sha256 }) => sha256),
  );
}

function findByRel(rel) {
  return (
    Object.values(load().items).find((item) => !item.deletedAt && item.storageName === rel) || null
  );
}

/** findByRel() for many files: reads the Vault once, as it is now. */
function activeFinder() {
  const byRel = new Map();
  for (const item of Object.values(load().items))
    if (!item.deletedAt && !byRel.has(item.storageName)) byRel.set(item.storageName, item);
  return (rel) => byRel.get(rel) || null;
}

function isMember(item) {
  // Records written before person membership were all added individually.
  return Boolean(item && (item.standalone !== false || item.personIds?.length));
}

function createRecord({ storageName, originalName, type, size, sha256, indexStatus = 'queued' }) {
  return {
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
}

function createItem(file) {
  const vault = load();
  const item =
    Object.values(vault.items).find(
      (entry) => !entry.deletedAt && entry.storageName === file.storageName,
    ) || createRecord(file);
  item.standalone = true;
  item.sha256 = file.sha256;
  vault.items[item.id] = item;
  save(vault);
  return item;
}

/**
 * Adds new files in one write, as every write rewrites the whole Vault: on their
 * own when they are `vaulted`, and to the people in it who have `sourceHandle`.
 * Returns the id of each, or null for one that is not in the Vault.
 */
function addFiles(files, { vaulted, sourceHandle }) {
  const vault = load();
  const people = peopleWithHandle(vault, [sourceHandle]);
  if (!files.length || (!vaulted && !people.length)) return files.map(() => null);
  const byRel = activeItemsByRel(vault);
  for (const file of files) {
    if (vaulted) {
      const item = { ...createRecord(file), standalone: true };
      vault.items[item.id] = item;
      byRel.set(file.storageName, item);
    }
    for (const { id } of people) addPersonFile(vault, byRel, file, id);
  }
  save(vault);
  return files.map(({ storageName }) => byRel.get(storageName).id);
}

function listPeople() {
  return Object.values(load().people || {}).map(({ id, name }) => ({ id, name }));
}

function isPersonVaulted(id) {
  return Object.hasOwn(readShared().people, id);
}

// The inverse of relFromUrl, encoding each segment the way the media scanner does.
function urlFromRel(rel) {
  return `/media-files/${rel.split('/').map(encodeURIComponent).join('/')}`;
}

function personMediaUrls(id) {
  return Object.values(load().items)
    .filter((item) => !item.deletedAt && item.personIds?.includes(id))
    .map(({ storageName }) => urlFromRel(storageName));
}

function activeItemsByRel(vault) {
  return new Map(
    Object.values(vault.items)
      .filter((item) => !item.deletedAt)
      .map((item) => [item.storageName, item]),
  );
}

function addPersonFile(vault, byRel, file, id, explicit = false) {
  const existing = byRel.get(file.storageName);
  if (existing?.excludedFromPersonVault && !explicit) return false;
  const item = existing || { ...createRecord(file), standalone: false };
  if (item.personIds?.includes(id) && (item.size != null || file.size == null)) return false;
  if (explicit) delete item.excludedFromPersonVault;
  item.personIds = [...new Set([...(item.personIds || []), id])];
  item.size ??= file.size;
  vault.items[item.id] = item;
  byRel.set(item.storageName, item);
  return true;
}

function handleKey(handle) {
  return typeof handle === 'string' ? handle.replace(/^@/, '').toLowerCase() : '';
}

function setPersonMembership(id, name, files, vaulted, handles = []) {
  const vault = load();
  const people = new Map(Object.entries(vault.people || {}));
  if (vaulted) {
    const explicit = !people.has(id);
    people.set(id, { id, name, handles: handles.map(handleKey) });
    const byRel = activeItemsByRel(vault);
    for (const file of files) {
      addPersonFile(vault, byRel, file, id, explicit);
    }
  } else {
    people.delete(id);
    for (const item of Object.values(vault.items)) {
      if (item.personIds?.includes(id))
        item.personIds = item.personIds.filter((value) => value !== id);
    }
  }
  vault.people = Object.fromEntries(people);
  save(vault);
}

function peopleWithHandle(vault, sourceHandles) {
  const handles = new Set(sourceHandles.map(handleKey).filter(Boolean));
  return Object.values(vault.people || {}).filter((person) =>
    person.handles?.some((handle) => handles.has(handle)),
  );
}

function captureAuthoredMedia(file, ...sourceHandles) {
  if (!sourceHandles.some(handleKey)) return null;
  const vault = load();
  const matches = peopleWithHandle(vault, sourceHandles);
  if (!matches.length) return null;
  const byRel = activeItemsByRel(vault);
  const existed = byRel.has(file.storageName);
  let changed = false;
  for (const { id } of matches) {
    if (addPersonFile(vault, byRel, file, id)) changed = true;
  }
  if (changed) save(vault);
  return existed ? null : byRel.get(file.storageName)?.id;
}

function captureIndexedMedia(persons, mediaRoot) {
  const vault = load();
  if (!Object.keys(vault.people || {}).length) return;
  const byRel = activeItemsByRel(vault);
  let changed = false;
  for (const { id, mediaUrls, linkedMediaUrls } of persons) {
    if (!Object.hasOwn(vault.people, id)) continue;
    for (const url of mediaUrls || []) {
      const storageName = relFromUrl(url);
      const type = storageName && MEDIA_EXTS.get(path.extname(storageName).toLowerCase());
      if (!type) continue;
      const existing = byRel.get(storageName);
      if (existing?.excludedFromPersonVault) continue;
      if (existing?.personIds?.includes(id)) {
        // A file linked by hand may not have been scanned yet.
        if (existing.indexStatus !== 'indexed' && !linkedMediaUrls?.includes(url)) {
          existing.indexStatus = 'indexed';
          existing.indexError = null;
          changed = true;
        }
        continue;
      }
      const stat = fs.statSync(path.join(mediaRoot, storageName), { throwIfNoEntry: false });
      if (!stat?.isFile()) continue;
      const file = {
        storageName,
        originalName: path.basename(storageName),
        type,
        size: stat.size,
        indexStatus: 'indexed',
      };
      if (addPersonFile(vault, byRel, file, id)) changed = true;
    }
  }
  if (changed) save(vault);
}

function releaseFiles(rels) {
  const vault = load();
  const paths = new Set(rels);
  let total = 0;
  for (const item of Object.values(vault.items)) {
    if (item.deletedAt || !isMember(item) || !paths.has(item.storageName)) continue;
    item.standalone = false;
    item.personIds = [];
    item.excludedFromPersonVault = true;
    total++;
  }
  if (total) save(vault);
  return total;
}

function isVaulted(rel) {
  return readShared().byRel.has(rel);
}

/** The paths of all files in the Vault, as a Map. Read-only, as it is shared. */
function vaultedFiles() {
  return readShared().byRel;
}

// How much of a person's media is in the Vault: 'all', 'some' or null. Returns
// a function over a person's mediaUrls so callers checking many people read the
// Vault once.
function vaultShare() {
  const rels = new Set(list().map((item) => item.storageName));
  return (urls = []) => {
    const vaulted = rels.size ? urls.filter((url) => rels.has(relFromUrl(url))).length : 0;
    if (!vaulted) return null;
    return vaulted === urls.length ? 'all' : 'some';
  };
}

// A person whose every file is in the Vault is Vault content in practice,
// even if they were never moved into the Vault as a person.
function onlyVaultMedia() {
  const share = vaultShare();
  return (urls) => share(urls) === 'all';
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

// Labels every active record whose file the face index already covers. Scans
// queue most files by path, without the record id setIndexStatus() needs.
function markIndexed(urls) {
  const indexed = new Set(urls);
  const vault = load();
  let changed = false;
  for (const item of Object.values(vault.items)) {
    if (item.deletedAt || item.indexStatus === 'indexed') continue;
    if (!indexed.has(urlFromRel(item.storageName))) continue;
    item.indexStatus = 'indexed';
    item.indexError = null;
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

// Member records by path and the people in the Vault, reused between requests
// while the database is unchanged (RC-54). While the Vault is locked every
// picture is checked against them (RC-210). Nothing may change these records.
let shared = null;

function readShared() {
  const token = sqliteStore.changeToken();
  if (shared?.token === token) return shared;
  const vault = load();
  const byRel = new Map(
    Object.values(vault.items)
      .filter((item) => !item.deletedAt && isMember(item))
      .map((item) => [item.storageName, item]),
  );
  const read = { token, byRel, people: vault.people || {} };
  shared = sqliteStore.changeToken() === token ? read : null;
  return read;
}

function decorate(files) {
  const { byRel } = readShared();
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
    .filter((item) => Boolean(item.deletedAt) === deleted && (deleted || isMember(item)))
    .sort((a, b) => (b.deletedAt || b.uploadedAt) - (a.deletedAt || a.uploadedAt));
}

function publicItem(item) {
  if (!item) return null;
  const safeItem = { ...item };
  delete safeItem.storageName;
  delete safeItem.trashName;
  delete safeItem.personIds;
  delete safeItem.standalone;
  delete safeItem.excludedFromPersonVault;
  delete safeItem.source;
  delete safeItem.trashPhotos;
  delete safeItem.trashCopy;
  delete safeItem.trashRule;
  delete safeItem.restoredAt;
  return safeItem;
}

// Null for a name that would lead out of the trash, as nothing there may be deleted.
function trashPathOf({ trashName }) {
  if (typeof trashName !== 'string' || ['', '.', '..'].includes(trashName)) return null;
  return path.basename(trashName) === trashName ? path.join(TRASH_DIR, trashName) : null;
}

function hasRecoveryCopy(item) {
  const trashPath = trashPathOf(item);
  return Boolean(trashPath && fs.existsSync(trashPath));
}

const trashThumbKey = (id) => `trash:${id}`;

function removeTrashThumb(id) {
  const name = thumbnailer.thumbFilename(trashThumbKey(id));
  fs.rmSync(path.join(TRASH_THUMBS_DIR, name), { force: true });
}

// Files that Rollcall moved to the trash by itself carry how long they are kept
// there and why they went (`trashRule`, see lib/recordingCleanup.js). Null for
// all others, which are kept for ROLLCALL_VAULT_TRASH_DAYS.
function ownKeepDays({ trashRule }) {
  const days = trashRule?.keepDays;
  return Number.isInteger(days) && days > 0 ? days : null;
}

/**
 * The deleted files that can still be restored, or whose record is all that is
 * left. `reason` says why a file is there that nobody deleted by hand.
 */
function listTrash() {
  const items = list({ deleted: true }).map((item) => ({
    id: item.id,
    name: item.originalName || path.basename(item.storageName),
    type: item.type,
    size: item.size,
    deletedAt: item.deletedAt,
    expiresAt: item.deletedAt + (ownKeepDays(item) ?? config.VAULT_TRASH_DAYS) * DAY,
    available: hasRecoveryCopy(item),
    ...(ownKeepDays(item) && { reason: item.trashRule.reason }),
    ...(needsCopy(item) && { copy: isCopied(item) ? 'done' : 'waiting' }),
  }));
  return {
    items,
    total: items.length,
    size: items.reduce((sum, item) => sum + (item.available ? item.size || 0 : 0), 0),
    keepDays: config.VAULT_TRASH_DAYS,
    autoDelete: config.VAULT_TRASH_CLEANUP,
    photos: config.VAULT_TRASH_PHOTOS || 0,
  };
}

/** Path of a small picture of a deleted file, or null when there is none. */
async function trashThumb(id) {
  const item = load().items[id];
  if (!item?.deletedAt || !hasRecoveryCopy(item)) return null;
  const key = trashThumbKey(id);
  const made = await thumbnailer.getOrCreateThumb(
    trashPathOf(item),
    key,
    item.type,
    TRASH_THUMBS_DIR,
  );
  return made && path.join(TRASH_THUMBS_DIR, thumbnailer.thumbFilename(key));
}

/**
 * Deletes trashed files for good, with everything kept for restoring them.
 * `choose` picks them from the records by id as they are right then; the
 * transaction keeps other processes, such as the cleanup script, from changing
 * those meanwhile. A file that cannot be removed keeps its record, so it can be
 * tried again. Returns the records of both kinds, `failed` with the error.
 */
function dropTrash(choose) {
  const removed = [];
  const failed = [];
  sqliteStore.transaction(() => {
    const vault = load();
    for (const item of choose(vault.items)) {
      try {
        // The picture goes first: it can be made again as long as the file is there.
        removeTrashThumb(item.id);
        const trashPath = trashPathOf(item);
        if (trashPath) fs.rmSync(trashPath, { force: true });
      } catch (error) {
        failed.push({ item, error });
        continue;
      }
      delete vault.items[item.id];
      removed.push(item);
    }
    if (removed.length) save(vault);
  });
  if (removed.length) {
    // Unless another Vault file has the name by now, whoever gets it next must
    // not inherit what was decided about the faces in this one.
    const names = removed.map((item) => item.storageName).filter((name) => !findByRel(name));
    faceCorrections.forgetFiles(new Set(names.map(urlFromRel)));
  }
  return { removed, failed };
}

/**
 * Deletes the trashed files with these ids for good. Returns the ids that were,
 * and those of files that could not be removed with the error code.
 */
function deleteFromTrash(ids) {
  const { removed, failed } = dropTrash((items) =>
    [...new Set(ids)].map((id) => items[id]).filter((item) => item?.deletedAt),
  );
  return {
    done: removed.map(({ id }) => id),
    failed: failed.map(({ item, error }) => ({ id: item.id, code: error.code || error.name })),
  };
}

// The Vault is younger than this, so no file was deleted before it.
const FIRST_DELETE = Date.UTC(2026, 0, 1) / 1000;

// Whether a file was deleted before `cutoffSeconds`. Not when its deletion time
// makes no sense, as a wrong clock or a wrong unit leaves behind: such a file
// is only ever deleted by hand.
function deletedBefore({ deletedAt, uploadedAt }, cutoffSeconds) {
  return (
    Number.isInteger(deletedAt) &&
    deletedAt >= FIRST_DELETE &&
    deletedAt >= uploadedAt &&
    deletedAt <= cutoffSeconds
  );
}

/**
 * Whether a file is past its keep time at `at`: deleted before `cutoffSeconds`
 * for most, and for one with a keep time of its own, that long before `at`.
 * Without `at`, the cutoff counts for all.
 */
function isExpired(item, cutoffSeconds, at) {
  const days = at === undefined ? null : ownKeepDays(item);
  return deletedBefore(item, days ? at - days * DAY : cutoffSeconds);
}

const isVideo = ({ type, storageName }) =>
  type === 'video' || MEDIA_EXTS.get(path.extname(storageName).toLowerCase()) === 'video';

// How far saving photos from a trashed video is, or null when that has not been
// tried. What was noted before a restore says nothing about this time.
function trashPhotosOf({ deletedAt, trashPhotos }) {
  return trashPhotos?.deletedAt === deletedAt ? trashPhotos : null;
}

// Whether a video must stay because its photos have not been dealt with (RC-182).
// One that Rollcall removed by itself never goes without that, also when photos
// were switched off since, or a script runs without the setting.
function isWaitingForPhotos(item) {
  const needsPhotos = config.VAULT_TRASH_PHOTOS !== 0 || ownKeepDays(item) !== null;
  return needsPhotos && isVideo(item) && !trashPhotosOf(item)?.done;
}

// Whether a file may only be deleted once a copy of it was sent to Telegram.
// That was decided when Rollcall moved it to the trash, so switching copies off
// later, or a script without the setting, deletes nothing that has none.
const needsCopy = ({ trashRule }) => trashRule?.copy === true;
// Also from an earlier stay in the trash, as the file never changes.
const isCopied = ({ trashCopy }) => trashCopy?.done === true;
const isWaitingForCopy = (item) => needsCopy(item) && !isCopied(item);

/** The files in the trash that still need a copy, those that were deleted first in front. */
function trashedWithoutCopy() {
  return list({ deleted: true })
    .filter((item) => isWaitingForCopy(item) && hasRecoveryCopy(item))
    .map((item) => ({
      id: item.id,
      deletedAt: item.deletedAt,
      expiresAt: item.deletedAt + ownKeepDays(item) * DAY,
      name: item.originalName,
      kind: item.type,
      path: trashPathOf(item),
      copy: item.trashCopy?.deletedAt === item.deletedAt ? item.trashCopy : null,
    }))
    .sort((a, b) => a.deletedAt - b.deletedAt);
}

/** Notes how far the copy of a file from trashedWithoutCopy() is; `done` lets the cleanup delete it. */
function setTrashCopy({ id, deletedAt }, state) {
  sqliteStore.transaction(() => {
    const vault = load();
    const item = vault.items[id];
    // One that was restored meanwhile has its copy all the same.
    if (!item || (item.deletedAt !== deletedAt && !state.done)) return;
    item.trashCopy = { ...state, deletedAt };
    save(vault);
  });
}

/** Notes that Telegram has these files already, whether they are in the trash or not. */
function setCopied(ids) {
  sqliteStore.transaction(() => {
    const vault = load();
    const items = ids.map((id) => vault.items[id]).filter((item) => item && !isCopied(item));
    for (const item of items) item.trashCopy = { done: true, deletedAt: item.deletedAt };
    if (items.length) save(vault);
  });
}

// What saving photos from a video in the trash needs.
const describeTrashedVideo = (item) => ({
  id: item.id,
  deletedAt: item.deletedAt,
  names: [path.basename(item.storageName), item.originalName],
  source: item.source,
  file: trashPathOf(item),
  photos: trashPhotosOf(item),
});

/** The videos in the trash that are past their keep time (see isExpired()), for saving photos. */
function trashedVideos(cutoffSeconds, at) {
  return list({ deleted: true })
    .filter((item) => isVideo(item) && isExpired(item, cutoffSeconds, at) && hasRecoveryCopy(item))
    .map(describeTrashedVideo);
}

/** The video in the trash with this id, or null when there is none to make photos from. */
function trashedVideo(id) {
  const item = load().items[id];
  return item?.deletedAt && isVideo(item) && hasRecoveryCopy(item)
    ? describeTrashedVideo(item)
    : null;
}

/** Whether a video from trashedVideos() or trashedVideo() has not been restored or deleted since. */
function isStillTrashed({ id, deletedAt }) {
  return load().items[id]?.deletedAt === deletedAt;
}

/**
 * Notes how far saving photos from a trashed video, or from several, is; `done`
 * lets the cleanup delete it.
 */
function setTrashPhotos(videos, state) {
  sqliteStore.transaction(() => {
    const vault = load();
    let changed = false;
    for (const { id, deletedAt } of [videos].flat()) {
      const item = vault.items[id];
      if (item?.deletedAt !== deletedAt) continue;
      item.trashPhotos = { ...state, deletedAt };
      changed = true;
    }
    if (changed) save(vault);
  });
}

/**
 * Deletes trashed files that are past their keep time (see isExpired()) for
 * good, or only lists them without `apply`. Videos whose photos are still to be
 * saved, or that still need a copy, are `waiting` and stay; only
 * deleteFromTrash() removes those.
 */
function pruneDeleted({ cutoffSeconds, at, apply = false } = {}) {
  if (!Number.isFinite(cutoffSeconds)) throw new Error('cutoffSeconds must be finite');
  const candidates = list({ deleted: true })
    .filter((item) => isExpired(item, cutoffSeconds, at))
    .map((item) => ({
      item: publicItem(item),
      hasOwnKeepTime: ownKeepDays(item) !== null,
      available: hasRecoveryCopy(item),
      waiting: isWaitingForPhotos(item) || isWaitingForCopy(item),
      waitingForCopy: isWaitingForCopy(item),
      trashPath: trashPathOf(item),
    }));

  if (!apply || !candidates.some(({ available, waiting }) => available && !waiting))
    return { candidates, removed: [], failed: [] };

  // Chosen again from the current records: one may just have been restored.
  const { removed, failed } = dropTrash((items) =>
    Object.values(items).filter(
      (item) =>
        isExpired(item, cutoffSeconds, at) &&
        !isWaitingForPhotos(item) &&
        !isWaitingForCopy(item) &&
        hasRecoveryCopy(item),
    ),
  );
  return {
    candidates,
    removed: removed.map(publicItem),
    failed: failed.map(({ item, error }) => ({ item: publicItem(item), error })),
  };
}

/**
 * Gives a file a second name without copying it, so gigabytes take no time and
 * no space (RC-171). Copies when that is not possible, such as when the trash
 * is on another disk. Never replaces an existing file.
 */
function linkOrCopy(source, destination) {
  if (!fs.lstatSync(source).isSymbolicLink()) {
    try {
      fs.linkSync(source, destination);
      return;
    } catch (err) {
      if (err.code === 'EEXIST') throw err;
    }
  }
  fs.copyFileSync(source, destination, fs.constants.COPYFILE_EXCL);
  fs.chmodSync(destination, 0o600);
}

const trashNameFor = ({ id, storageName }) => `${id}-${path.basename(storageName)}`;

// Puts the file in the trash as well; the caller then removes it from the media
// directory. Until completeDeletes() nothing else has changed, so
// abortDelete() can still take it back. `find` is for many files at once.
function prepareDelete(mediaRoot, url, find = findByRel) {
  const rel = relFromUrl(url);
  const item = rel ? find(rel) : null;
  // Released records stay behind as exclusions; their files belong to the Library.
  if (!item || item.deletedAt || !isMember(item)) return null;
  const source = path.resolve(mediaRoot, item.storageName);
  const root = path.resolve(mediaRoot) + path.sep;
  if (!source.startsWith(root) || !fs.existsSync(source)) {
    throw new Error('vault media file is missing');
  }
  fs.mkdirSync(TRASH_DIR, { recursive: true, mode: 0o700 });
  const trashName = trashNameFor(item);
  const trashPath = path.join(TRASH_DIR, trashName);
  // Left there when an earlier delete was cut off.
  fs.rmSync(trashPath, { force: true });
  linkOrCopy(source, trashPath);
  return { item, rel, trashName, trashPath };
}

// A deleted file's metadata goes with it, so what photos of a video need from it
// is kept in its record. Null when it names no source, as after a restore.
function sourceOf(meta) {
  const { author, authorHandle, createdAt, sourceUrl, provenance } = meta || {};
  const source = {
    author,
    authorHandle,
    createdAt,
    provenance: {
      sourceUrl: provenance?.sourceUrl || sourceUrl,
      sourceAccount: provenance?.sourceAccount,
    },
  };
  return authorHandle || Object.values(source.provenance).some(Boolean) ? source : null;
}

function readMetadata() {
  try {
    return mediaMeta.getSharedMediaMeta();
  } catch (err) {
    // The files have left the media directory by now, so the delete must go on.
    logger.warn(`Deleted Vault videos keep no account for later photos: ${err.name}`);
    return {};
  }
}

/**
 * Marks prepared files as deleted, all in one write. Call it before their
 * metadata is removed. A prepared file can carry a `trashRule`.
 */
function completeDeletes(prepared) {
  if (!prepared.length) return;
  const metadata = readMetadata();
  const vault = load();
  for (const {
    item: { id },
    trashName,
    trashRule,
  } of prepared) {
    const item = vault.items[id];
    if (!item) continue;
    item.deletedAt = Math.floor(Date.now() / 1000);
    item.trashName = trashName;
    item.indexStatus = 'deleted';
    item.indexError = null;
    // What an earlier stay in the trash left says nothing about this one.
    if (trashRule) item.trashRule = trashRule;
    else delete item.trashRule;
    const source = isVideo(item) && sourceOf(metadata[item.storageName]);
    if (source) item.source = source;
  }
  save(vault);
}

function abortDelete(prepared) {
  if (prepared?.trashPath) fs.rmSync(prepared.trashPath, { force: true });
}

/**
 * Puts files back whose delete was cut off, as by a restart, after they had left
 * the media directory. Their record is still active and the only copy is in the
 * trash, where nothing lists it. A restore that was cut off looks the same.
 */
function undoCutOffDeletes(mediaRoot) {
  if (!fs.existsSync(TRASH_DIR)) return;
  const names = new Set(fs.readdirSync(TRASH_DIR));
  for (const item of Object.values(load().items)) {
    const trashName = trashNameFor(item);
    if (item.deletedAt || !names.has(trashName)) continue;
    const destination = path.join(mediaRoot, item.storageName);
    if (fs.existsSync(destination) || !fs.existsSync(path.dirname(destination))) continue;
    linkOrCopy(path.join(TRASH_DIR, trashName), destination);
    fs.rmSync(path.join(TRASH_DIR, trashName));
  }
}

function restore(mediaRoot, id) {
  const vault = load();
  const item = vault.items[id];
  if (!item || !item.deletedAt || !item.trashName) return null;
  const source = path.join(TRASH_DIR, item.trashName);
  const destination = path.resolve(mediaRoot, item.storageName);
  const root = path.resolve(mediaRoot) + path.sep;
  if (!destination.startsWith(root)) throw new Error('deleted vault item is unavailable');
  if (!fs.existsSync(source)) throw new Error('the recovery copy is missing');
  if (fs.existsSync(destination)) throw new Error('a file with this vault name already exists');
  // Commit membership before the file reappears, so a failure can never leave
  // the restored file in the media dir without an active record (it would show
  // as ordinary Library media while the Vault is locked). The recovery copy is
  // kept until the file is back, and a failed copy rolls the record back so
  // the restore stays retryable.
  const previous = { ...item };
  item.deletedAt = null;
  item.trashName = null;
  delete item.trashRule;
  // Someone wants it, so lib/recordingCleanup.js leaves it alone for a while.
  item.restoredAt = Math.floor(Date.now() / 1000);
  item.indexStatus = 'queued';
  item.indexError = null;
  save(vault);
  try {
    linkOrCopy(source, destination);
    fs.chmodSync(destination, 0o600);
  } catch (err) {
    // EEXIST means another file took the name; it is not ours to remove.
    if (err.code !== 'EEXIST') fs.rmSync(destination, { force: true });
    vault.items[id] = previous;
    save(vault);
    throw err;
  }
  fs.rmSync(source, { force: true });
  removeTrashThumb(id);
  return item;
}

module.exports = {
  decorate,
  findActiveByHash,
  activeHashes,
  addFiles,
  findByRel,
  isVaulted,
  vaultedFiles,
  onlyVaultMedia,
  vaultShare,
  isPersonVaulted,
  personMediaUrls,
  listPeople,
  setPersonMembership,
  captureAuthoredMedia,
  captureIndexedMedia,
  handleKey,
  releaseFiles,
  createItem,
  removeItem,
  setIndexStatus,
  markIndexed,
  list,
  activeFinder,
  prepareDelete,
  completeDeletes,
  abortDelete,
  undoCutOffDeletes,
  publicItem,
  pruneDeleted,
  trashedVideos,
  trashedVideo,
  isStillTrashed,
  setTrashPhotos,
  trashedWithoutCopy,
  setTrashCopy,
  setCopied,
  listTrash,
  trashThumb,
  deleteFromTrash,
  restore,
  relFromUrl,
  urlFromRel,
};
