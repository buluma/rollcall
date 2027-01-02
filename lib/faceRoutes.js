'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { performance } = require('node:perf_hooks');
const formidable = require('formidable');
const sharp = require('sharp');
const mediaMeta = require('./mediaMeta');
const dedupScanner = require('./dedupScanner');
const thumbnailer = require('./thumbnailer');
const { findMediaFiles } = require('./mediaScanner');
const { NO_FACE_URL, NO_FACE_SVG } = require('./noFace');
const { cardFilename, cardPictureRatio, cardPictureUrl } = require('./cardPictures');
const { MAX_RESULTS: MAX_SMART_RESULTS } = require('./clipIndex');
const { outdoorScore, MIN_SCORE: MIN_OUTDOOR_SCORE } = require('./outdoorScenes');
const { albumFaceMetadata } = require('./albumCovers');
const logger = require('./logger');
const { noteTelegramCopies } = require('./recordings');
const vaultStore = require('./vaultStore');
const sqliteStore = require('./sqliteStore');
const { createDeferredIndexQueue } = require('./deferredIndexQueue');
const auth = require('./auth');
const { hasTag, collectTagCounts } = require('./hashtags');
const { collectScreenLabels, filesWithScreenLabel } = require('./screenLabels');
const { registerReverseImageRoutes } = require('./reverseImageRoutes');
const { registerPhotoSetRoutes } = require('./photoSetRoutes');
const { registerFileAlbumRoutes } = require('./fileAlbumRoutes');
const { registerMomentAlbumRoutes } = require('./momentAlbumRoutes');
const { registerWatchPositionRoutes } = require('./watchPositionRoutes');
const { createMediaDeletion, decodedRel, cleanupDeletedMediaMeta } = require('./mediaDeletion');
const { createReverseImageLibrary, createFingerprintCache } = require('./reverseImageLibrary');

// Names the local day a file belongs to like 2025-3-1, or null without a
// date. Uses the browser's calendar so midnight matches its day headers.
// `timeOf` says which of its dates counts. Throws a RangeError for an unknown
// time zone.
function localDays(timeZone, timeOf = ({ createdAt }) => createdAt) {
  const calendar = new Intl.DateTimeFormat('en-US', {
    timeZone: String(timeZone),
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
  });
  return (file) => {
    const timestamp = Number(timeOf(file)) * 1000;
    if (!(timestamp > 0 && timestamp <= 8640000000000000)) return null;
    const [month, day, year] = calendar.format(timestamp).split('/');
    return `${year}-${month}-${day}`;
  };
}

// Files of earlier years on today's day and month, in the viewer's time zone
// (RC-199). In a year without a 29 February those of that day count on the 28th,
// or they would show up only once in four years.
function onThisDay(timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone) {
  const dayOf = localDays(timeZone);
  const split = (createdAt) => dayOf({ createdAt })?.split(/-(.*)/) || [];
  const [thisYear, today] = split(Date.now() / 1000);
  const isLeapYear = new Date(Date.UTC(thisYear, 1, 29)).getUTCMonth() === 1;
  const days = today === '2-28' && !isLeapYear ? [today, '2-29'] : [today];
  return (createdAt) => {
    const [year, day] = split(createdAt);
    return Number(year) < Number(thisYear) && days.includes(day);
  };
}

function datePredicate(value, offset, timeZone) {
  if (value === undefined || value === '') return () => true;
  if (value === 'on-this-day') return onThisDay(timeZone);
  if (typeof value !== 'string' || !['today', 'week', 'month', 'older'].includes(value)) {
    throw new Error('date must be one of: today, week, month, older, on-this-day');
  }
  if (
    offset !== undefined &&
    (typeof offset !== 'string' || !/^-?\d+$/.test(offset) || Math.abs(Number(offset)) > 1440)
  ) {
    throw new Error('dateOffset must be a timezone offset in minutes');
  }
  const now = Date.now();
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  const day = 24 * 60 * 60 * 1000;
  const offsetMs = Number(offset) * 60 * 1000;
  const todayStart =
    offset === undefined ? start.getTime() : Math.floor((now - offsetMs) / day) * day + offsetMs;
  return (createdAt) => {
    const timestamp = Number(createdAt || 0) * 1000;
    const age = now - timestamp;
    if (value === 'today') return timestamp >= todayStart;
    if (value === 'week') return age >= 0 && age <= 7 * day;
    if (value === 'month') return age >= 0 && age <= 30 * day;
    return age > 30 * day;
  };
}

// A test for values in [from, to), read from two optional query parameters. A
// range leaves out values that are not known, such as a file without a date.
function rangePredicate(query, fromName, toName) {
  const bound = (name) => {
    const raw = query[name];
    if (raw === undefined || raw === '') return null;
    const value = typeof raw === 'string' ? Number(raw) : NaN;
    if (!Number.isFinite(value) || value < 0)
      throw new Error(`${name} must be a single number, 0 or more`);
    return value;
  };
  const from = bound(fromName);
  const to = bound(toName);
  if (from === null && to === null) return () => true;
  return (value) => Number.isFinite(value) && value >= (from ?? 0) && value < (to ?? Infinity);
}

function matchesMediaSearch(file, search, ocrText) {
  if (!search) return true;
  const name = decodeURIComponent(file.url.split('/').pop() || file.url).toLowerCase();
  if (name.includes(search)) return true;
  return [
    file.author?.name,
    file.author?.handle,
    file.description,
    typeof ocrText === 'function' ? ocrText(file.url) : '',
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase()
    .includes(search);
}

// Someone in fewer files than this does not appear frequently.
const MIN_FREQUENT_FILES = 5;
const MAX_FREQUENT_PEOPLE = 12;

// The gap after an indexing run: this many times as long as the run took, up to
// the maximum. The first files after a quiet time are indexed at once.
const SCAN_REST_FACTOR = 4;
const MAX_SCAN_REST_MS = 3 * 60_000;

function createFaceRoutes({
  onInboxReviewed = () => {},
  mediaDataDir,
  scanMediaDir,
  // Optional faster scanMediaDir() for routes that only show the library; it
  // may be slightly out of date. See lib/mediaScanner.js.
  listMediaDir = scanMediaDir,
  mediaExts,
  facesDir,
  mediaThumbsDir,
  // Whether cards show the whole-frame pictures of cardPictures.js (RC-192).
  showCardPictures = false,
  facesBuildIndex,
  facesStatus,
  getPersons,
  setPersonQualityReviewed,
  getFaceCoverage,
  getAlbumFaces,
  reconcileLibrary,
  integrity,
  portraits,
  getOperationHistory,
  getDuplicatePersonSuggestions,
  getMergeSuggestions,
  getMatchEvidence,
  getMixedGroups,
  getSeenTogether,
  getSplitSuggestions,
  keepFaces,
  splitPerson,
  dismissDuplicatePersonSuggestion,
  renamePerson,
  // People made by hand from Vault files, and the undo. Omitted means these
  // routes are not mounted.
  createPerson,
  linkPersonMedia,
  unlinkPersonMedia,
  // Puts uploads and saved photos without a detected face on their account's
  // person. Omitted means such files stay on nobody's profile.
  linkAccountMedia,
  mergePerson,
  deletePerson,
  getPersonWithFaces,
  resolvePersonPath,
  rejectFace,
  reassignFace,
  unpinFace,
  setFaceCover,
  deleteMediaFile,
  deleteMediaFiles,
  linkPersonJid,
  getFavorites,
  toggleFavorite,
  toggleFavoritePerson,
  getSavedCollections,
  saveCollection,
  updateSavedCollection,
  deleteSavedCollection,
  // Moment Albums store (lib/momentAlbumStore.js, RC-76). Omitted means the
  // /moment-albums routes are not mounted.
  momentAlbums,
  // How far videos were watched (lib/watchPositionStore.js, RC-197). Omitted means
  // the /watch-position routes are not mounted.
  watchPositions,
  // Albums of picked files (lib/fileAlbumStore.js, RC-196). Omitted means the
  // /file-albums routes are not mounted.
  fileAlbums,
  // Photo set picker (lib/photoSetPicker.js). Omitted means the /photo-sets
  // routes are not mounted.
  pickPhotos,
  pickImportPhotos,
  // Photos from trashed Vault videos (lib/trashPhotos.js), which share the queue
  // of the photo sets. Optional.
  trashPhotos,
  // Image scorer (lib/imageQuality.js). Omitted means /image-quality is not
  // mounted.
  scoreImage,
  // Replaces similarShots.scan, so that a server can know when a scan runs.
  // Optional.
  scanSimilarShots,
  // Wraps the storing of an upload and a duplicate scan, for the same reason.
  // Optional.
  trackJob = (job) => job,
  // A second, independent password gate scoped to vault items only (see
  // server.js/bun-server.js — both derive this from ROLLCALL_SESSION_SECRET
  // with domain separation, never reusing the main session secret directly,
  // so a stolen main-session cookie can't be replayed as a vault-unlock
  // cookie). vaultConfigured=false (the default) means this feature is off
  // and every vault-gated check below is a no-op, matching pre-existing
  // behavior for hosts that never set it up.
  vaultConfigured = false,
  vaultSessionSecret = null,
  // CLIP semantic search (lib/clipIndex.js): clipSearch(text, files) ranks
  // the given files against the query, and clipStatus(files) reports how
  // many of them have a vector yet. Omitted means /media-list?smart=1 503s.
  // It returns every match, best first: the route cuts the list after its filters.
  // clipSearch also gets { scenes }: whether pictures of other scenes in a
  // video may count (RC-163). A result with a time `t` ranks by such a picture.
  clipSearch,
  clipStatus,
  // Reverse search's crop-tolerant visual matching (RC-12): a file's stored
  // CLIP vector, and a CLIP embedding of an uploaded query. Optional.
  // /media-list?place=outdoors reads the vectors too, and 503s without them.
  clipVectorFor,
  clipEmbedQuery,
  // "Find more like this" (RC-74): clipSimilar(url, files) ranks the given
  // files against the stored vector of the file at url. Omitted means
  // /similar 503s.
  clipSimilar,
  // On-screen text read by OCR (lib/ocrIndex.js), url -> string. Plain
  // search matches it alongside captions and names. Optional.
  ocrText,
  // ocrMatch(url, query) -> {t, snippet} | null: where a plain search's
  // text was seen on screen (RC-73), t in seconds for a video frame or null.
  // Looked up only for the returned page. Optional.
  ocrMatch,
  getOcrStatus,
  routerFactory = () => require('express').Router(),
  staticFactory = (directory, isLocked) => {
    const serve = require('express').static(directory);
    return (req, res, next) => {
      if (isLocked?.(req, req.path)) return res.status(403).json({ error: 'Vault locked' });
      serve(req, res, next);
    };
  },
} = {}) {
  if (!mediaDataDir) throw new Error('createFaceRoutes: mediaDataDir required');
  if (typeof scanMediaDir !== 'function')
    throw new Error('createFaceRoutes: scanMediaDir required');
  if (!mediaExts) throw new Error('createFaceRoutes: mediaExts required');
  if (typeof facesBuildIndex !== 'function')
    throw new Error('createFaceRoutes: facesBuildIndex required');
  if (typeof facesStatus !== 'function') throw new Error('createFaceRoutes: facesStatus required');
  if (typeof getPersons !== 'function') throw new Error('createFaceRoutes: getPersons required');
  if (typeof getFaceCoverage !== 'function')
    throw new Error('createFaceRoutes: getFaceCoverage required');
  if (typeof getDuplicatePersonSuggestions !== 'function')
    throw new Error('createFaceRoutes: getDuplicatePersonSuggestions required');
  // getPersons() returns slugs, so profile links use them even for a host app
  // wired before resolvePersonPath existed. Fall back to a lookup over the
  // current persons for those apps; it cannot see reserved slugs of deleted
  // persons, which only resolvePersonPath tracks.
  const resolvePath =
    typeof resolvePersonPath === 'function'
      ? resolvePersonPath
      : (segment) => {
          const people = getPersons();
          const person =
            people.find((p) => p.id === segment) || people.find((p) => p.slug === segment);
          return person ? { id: person.id, slug: person.slug ?? null } : null;
        };
  if (typeof renamePerson !== 'function')
    throw new Error('createFaceRoutes: renamePerson required');
  if (typeof mergePerson !== 'function') throw new Error('createFaceRoutes: mergePerson required');
  if (typeof deletePerson !== 'function')
    throw new Error('createFaceRoutes: deletePerson required');
  if (typeof getPersonWithFaces !== 'function')
    throw new Error('createFaceRoutes: getPersonWithFaces required');
  if (typeof rejectFace !== 'function') throw new Error('createFaceRoutes: rejectFace required');
  if (typeof reassignFace !== 'function')
    throw new Error('createFaceRoutes: reassignFace required');
  if (typeof unpinFace !== 'function') throw new Error('createFaceRoutes: unpinFace required');
  if (typeof setFaceCover !== 'function')
    throw new Error('createFaceRoutes: setFaceCover required');
  if (typeof deleteMediaFile !== 'function')
    throw new Error('createFaceRoutes: deleteMediaFile required');
  if (typeof linkPersonJid !== 'function')
    throw new Error('createFaceRoutes: linkPersonJid required');
  // Favorites callbacks are optional — a host app that doesn't wire favorite
  // support shouldn't be forced to stub out four no-op functions just to
  // mount this router. The routes below that need one are only registered
  // when it's actually supplied.

  // buildIndex() no-ops with { busy: true } when a run is already in
  // progress (e.g. a TikTok download's own auto-index) — POST /index-faces
  // used to call it directly and swallow that outcome, silently dropping
  // whatever the scan meant to index while telling the UI it "started".
  // Queue instead: a busy batch gets put back and retried rather than
  // thrown away.
  // Keyed by URL rather than a plain array — POST /index-faces enqueues a
  // full scanMediaDir() snapshot each time, so repeated clicks (or one
  // click landing every second while a run stays busy) would otherwise
  // pile up duplicate entries for the same file. buildIndex() doesn't
  // dedupe its input list, so duplicates meant the same file got detected
  // twice in one run. One pending entry per file is all a scan needs.
  let pendingScanFiles = new Map();
  let scanDraining = false;
  // A run reads and writes the whole face index, however few files it is for,
  // and nothing else gets a turn meanwhile. So runs for files that keep arriving
  // leave a gap, and the files that come in it share the next run (RC-186).
  let scanRestUntil = 0;
  let scanRestTimer = null;
  // Set while someone waits for a scan they asked for, which skips the gap.
  let scanAsked = false;
  const scanRest = () => (scanAsked ? 0 : Math.max(0, scanRestUntil - Date.now()));
  // A file deleted while it waited would fail as missing on every retry.
  const deferredScans = createDeferredIndexQueue((files) =>
    enqueueScan(
      files.filter((file) => {
        const rel = vaultStore.relFromUrl(file.url);
        return rel && fs.existsSync(path.join(mediaDataDir, rel));
      }),
    ),
  );

  // Only files that arrived with a sourceHandle, so a rescan of the library
  // never puts back a file someone removed from a person.
  function linkToAccounts(files) {
    if (typeof linkAccountMedia !== 'function') return;
    const byHandle = Map.groupBy(
      files.filter((file) => file.sourceHandle),
      (file) => file.sourceHandle,
    );
    for (const [handle, group] of byHandle) {
      try {
        const result = linkAccountMedia(
          handle,
          group.map((file) => file.url),
        );
        if (!result.ok) throw new Error(result.error);
      } catch (err) {
        logger.warn(`[rollcallRoutes] could not add files to their person: ${err.message}`);
      }
    }
  }

  async function drainScanQueue() {
    scanDraining = true;
    try {
      while (pendingScanFiles.size && !scanRest()) {
        const asked = scanAsked;
        scanAsked = false;
        const batch = Array.from(pendingScanFiles.values());
        pendingScanFiles = new Map();
        vaultStore.setIndexStatus(batch.map((file) => file.vaultId).filter(Boolean), 'indexing');
        const startedAt = Date.now();
        let outcome;
        try {
          outcome = await facesBuildIndex(batch);
        } catch (err) {
          logger.error(`[rollcallRoutes] index-faces batch failed: ${err.message}`);
          vaultStore.setIndexStatus(
            batch.map((file) => file.vaultId).filter(Boolean),
            'failed',
            err.message,
          );
          continue;
        }
        if (outcome?.busy) {
          for (const file of batch) {
            if (!pendingScanFiles.has(file.url)) pendingScanFiles.set(file.url, file);
          }
          scanAsked ||= asked;
          await new Promise((resolve) => setTimeout(resolve, 1000));
          continue;
        }
        const took = Date.now() - startedAt;
        scanRestUntil = Date.now() + Math.min(took * SCAN_REST_FACTOR, MAX_SCAN_REST_MS);
        if (outcome?.ok === false || outcome?.retryable) {
          // A run that finished names the files it could not read; the rest were indexed.
          const unread =
            outcome.ok && outcome.skipped
              ? new Set(outcome.skipped.filter((item) => item.transient).map((item) => item.url))
              : null;
          const failed = (file) => !unread || unread.has(file.url);
          const ids = (files) => files.map((file) => file.vaultId).filter(Boolean);
          vaultStore.setIndexStatus(
            ids(batch.filter(failed)),
            'failed',
            outcome.error || 'indexing failed',
          );
          const indexed = batch.filter((file) => !failed(file));
          vaultStore.setIndexStatus(ids(indexed), 'indexed');
          linkToAccounts(indexed);
          if (outcome.retryable !== false) deferredScans.defer(batch.filter(failed));
        } else {
          deferredScans.resetBackoff();
          vaultStore.setIndexStatus(batch.map((file) => file.vaultId).filter(Boolean), 'indexed');
          linkToAccounts(batch);
        }
      }
    } finally {
      scanDraining = false;
    }
    startScanQueue();
  }

  function startScanQueue() {
    if (scanDraining || !pendingScanFiles.size) return;
    clearTimeout(scanRestTimer);
    const rest = scanRest();
    if (!rest) return void drainScanQueue();
    scanRestTimer = setTimeout(startScanQueue, rest);
    scanRestTimer.unref?.();
  }

  function enqueueScan(files) {
    // A library rescan does not know the account a waiting upload came with.
    for (const file of files)
      pendingScanFiles.set(file.url, { ...pendingScanFiles.get(file.url), ...file });
    startScanQueue();
  }

  // People don't store a separate "last updated" field. Derive it from the
  // newest media attached to each person, preferring the post's stored date
  // and falling back to filesystem mtime for manually-added/legacy files —
  // the same ordering contract used by mediaScanner.js.
  function mediaUpdatedAt(url, allMeta) {
    let decodedUrl;
    try {
      decodedUrl = decodeURIComponent(url);
    } catch {
      return 0;
    }
    if (!decodedUrl.startsWith('/media-files/')) return 0;
    const rel = decodedUrl.slice('/media-files/'.length);
    const metaDate = Number(allMeta[rel]?.createdAt);
    if (Number.isFinite(metaDate) && metaDate > 0) return metaDate;

    const absPath = path.resolve(mediaDataDir, rel);
    const root = path.resolve(mediaDataDir) + path.sep;
    if (!absPath.startsWith(root)) return 0;
    try {
      return fs.statSync(absPath).mtimeMs / 1000;
    } catch {
      return 0;
    }
  }

  /** A file's size in bytes, or undefined when it cannot be read. */
  function mediaSize(url) {
    const rel = vaultStore.relFromUrl(url);
    if (!rel) return undefined;
    try {
      return fs.statSync(path.join(mediaDataDir, rel)).size;
    } catch {
      return undefined;
    }
  }

  function personLatestMediaAt(person, allMeta) {
    return Math.max(0, ...(person.mediaUrls || []).map((url) => mediaUpdatedAt(url, allMeta)));
  }

  // When a person's newest file arrived in the library (provenance.arrivedAt),
  // regardless of the post's own date. Files from before arrival tracking have
  // no arrival time and count as 0.
  function personLatestArrivalAt(person, allMeta) {
    return Math.max(
      0,
      ...(person.mediaUrls || []).map((url) => {
        let rel;
        try {
          rel = decodeURIComponent(url).slice('/media-files/'.length);
        } catch {
          return 0;
        }
        const arrivedAt = Number(allMeta[rel]?.provenance?.arrivedAt);
        return Number.isFinite(arrivedAt) && arrivedAt > 0 ? arrivedAt : 0;
      }),
    );
  }

  const router = routerFactory();
  registerReverseImageRoutes(router, {
    library: createReverseImageLibrary({
      mediaDataDir,
      scanMediaDir,
      isVaultUnlocked,
      // Persisted so the first search after a restart doesn't re-hash the
      // whole library (RC-46).
      fingerprintCache: createFingerprintCache(sqliteStore),
      ...(clipVectorFor ? { clipVectorFor } : {}),
    }),
    clipEmbedQuery: clipEmbedQuery || null,
  });

  // req.get() is implemented by both the real Express Router and
  // lib/bunRouter.js's nodeRequest shim (unlike req.headers.cookie, which
  // only the former exposes directly) — reading the cookie this way keeps
  // this check working under both without threading a per-server cookie
  // parser through createFaceRoutes' options.
  function isVaultUnlocked(req) {
    if (!vaultConfigured) return true;
    const cookieHeader = (typeof req.get === 'function' && req.get('cookie')) || '';
    const match = cookieHeader
      .split(';')
      .map((part) => part.trim())
      .find((part) => part.startsWith('rollcall_vault_session='));
    if (!match) return false;
    let token;
    try {
      token = decodeURIComponent(match.slice('rollcall_vault_session='.length));
    } catch {
      return false;
    }
    return auth.verifySession(token, vaultSessionSecret);
  }

  // While locked, people built only from Vault files are hidden too:
  // nothing of theirs is viewable, and their cover would be refused.
  function libraryPeople(req) {
    const hidden = new Set(vaultStore.listPeople().map(({ id }) => id));
    const people = getPersons().filter(({ id }) => !hidden.has(id));
    if (isVaultUnlocked(req)) return people;
    const onlyVault = vaultStore.onlyVaultMedia();
    return people.filter(({ mediaUrls }) => !onlyVault(mediaUrls));
  }

  // The same rule for one person named in a request, so an ID or slug cannot
  // reach someone the lists leave out.
  function personLocked(req, id) {
    if (isVaultUnlocked(req)) return false;
    if (vaultStore.isPersonVaulted(id)) return true;
    const person = sqliteStore.readFaceIndexEntity('persons', id);
    return Boolean(person) && vaultStore.onlyVaultMedia()(person.mediaUrls);
  }

  // A face is locked with the file it was found in, or with its person.
  function faceLocked(req, id) {
    if (isVaultUnlocked(req)) return false;
    const face = sqliteStore.readFaceIndexEntity('faces', id);
    if (!face) return false;
    return !visibleMediaUrls(req, [face.mediaUrl]).length || personLocked(req, face.personId);
  }

  // Whether a person's cover crop must stay hidden while locked. The face
  // it was copied from isn't stored, and copyBestCrop() in
  // lib/faceIndexer.js is handed different face sets on different paths
  // (a handle's largest sub-cluster, a pinned face), so re-deriving its
  // pick could name the wrong face. The cover is a byte copy of one face
  // crop, so match it against this person's crops instead. A cover that
  // matches none of them (stale, or an unreadable crop) stays hidden.
  // Callers that already hold the person's mediaUrls pass them, which skips
  // reading the person's record (slow when checking every person).
  function personCoverHidden(personId, vaultRels, mediaUrls) {
    const urls = mediaUrls || sqliteStore.readFaceIndexEntity('persons', personId)?.mediaUrls || [];
    const vaulted = (url) => vaultRels.has(vaultStore.relFromUrl(url));
    if (!urls.some(vaulted)) return false;
    if (urls.every(vaulted)) return true;
    // Without any face the cover is the same picture for everyone.
    const hasFace = () => sqliteStore.readFaceIndexEntity('persons', personId)?.faceCount !== 0;
    if (!facesDir) return hasFace();
    let cover;
    try {
      cover = fs.readFileSync(path.join(facesDir, `${personId}.jpg`));
    } catch {
      return hasFace();
    }
    // Pages request many crops at once, so only mixed people read their faces.
    const faces = sqliteStore.readFaceIndex(['faces'], personId)?.faces || [];
    const sources = faces.filter(({ cropUrl }) => {
      if (typeof cropUrl !== 'string') return false;
      const crop = path.join(facesDir, path.basename(cropUrl));
      try {
        return fs.statSync(crop).size === cover.length && fs.readFileSync(crop).equals(cover);
      } catch {
        return false;
      }
    });
    return !sources.length || sources.some(({ mediaUrl }) => vaulted(mediaUrl));
  }

  // The masonry layout needs the shape of a picture before it loads (RC-193).
  async function withRatios(files) {
    if (!showCardPictures || !mediaThumbsDir) return files;
    return Promise.all(
      files.map(async (file) => {
        const ratio = await cardPictureRatio(vaultStore.relFromUrl(file.url), mediaThumbsDir);
        return ratio ? { ...file, ratio } : file;
      }),
    );
  }

  function visibleMediaUrls(req, urls) {
    if (isVaultUnlocked(req)) return urls;
    return vaultStore
      .decorate(urls.map((url) => ({ url })))
      .filter((file) => !file.vaultId)
      .map((file) => file.url);
  }

  function lockedStatic(check) {
    return (req, rawPath) => {
      if (isVaultUnlocked(req)) return false;
      const pathname = path.posix.normalize(decodedPath(rawPath));
      return check(pathname.slice(1));
    };
  }

  function decodedPath(rawPath) {
    try {
      return decodeURIComponent(rawPath);
    } catch {
      return rawPath;
    }
  }

  // Maintenance inventory includes Vault files, so require its independent unlock.
  function maintenanceFiles(req, requireComplete = false) {
    if (!isVaultUnlocked(req)) throw new Error('Unlock Vault before inspecting the whole library.');
    fs.accessSync(mediaDataDir, fs.constants.R_OK);
    const files = [];
    const complete = scanMediaDir(mediaDataDir, mediaDataDir, files);
    if (requireComplete && complete === false)
      throw new Error('Incomplete media scan. Verify storage before reconciliation.');
    return files;
  }
  if (portraits) {
    const control = (action) => (req, res) => {
      if (!isVaultUnlocked(req)) return res.status(403).json({ error: 'Unlock Vault first' });
      if (action === 'start') {
        const { all, personId } = req.body || {};
        if (
          !(all === true && personId === undefined) &&
          !(all === undefined && typeof personId === 'string' && /^person_[\w-]+$/.test(personId))
        )
          return res.status(400).json({ error: 'Choose a person or all people' });
        if (!portraits.start(personId))
          return res.status(409).json({ error: 'Portrait refresh already running' });
        res.status(202);
      }
      if (action === 'cancel') {
        const jobId = req.body?.jobId;
        if (typeof jobId !== 'string' || !jobId)
          return res.status(400).json({ error: 'Portrait job ID required' });
        if (!portraits.cancel(jobId))
          return res.status(409).json({ error: 'That portrait refresh is no longer active' });
      }
      res.json(portraits.status());
    };
    router.get('/portraits', control('status'));
    router.post('/portraits/start', control('start'));
    router.post('/portraits/cancel', control('cancel'));
  }
  if (integrity) {
    const control = (action) => (req, res) => {
      if (!isVaultUnlocked(req)) return res.status(403).json({ error: 'Unlock Vault first' });
      const { days, verify = false } = req.body || {};
      if (typeof verify !== 'boolean' || (action === 'schedule' && ![0, 1, 7].includes(days)))
        return res.status(400).json({ error: 'Invalid integrity check options' });
      if (action === 'scan' && !integrity.start(verify))
        return res.status(409).json({ error: 'Integrity check already running' });
      if (action === 'cancel') integrity.cancel();
      if (action === 'schedule') integrity.schedule(days, verify);
      res.json(integrity.status());
    };
    router.get('/integrity', control('status'));
    for (const action of ['scan', 'cancel', 'schedule'])
      router.post('/integrity/' + action, control(action));
    // Accepts the current size and modification time of reported changed files.
    router.post('/integrity/accept', async (req, res) => {
      if (!isVaultUnlocked(req)) return res.status(403).json({ error: 'Unlock Vault first' });
      const { completedAt, paths } = req.body || {};
      if (
        typeof completedAt !== 'number' ||
        (paths !== undefined &&
          (!Array.isArray(paths) || !paths.every((rel) => typeof rel === 'string')))
      )
        return res.status(400).json({ error: 'Invalid integrity check options' });
      try {
        await integrity.accept(completedAt, paths);
        res.json(integrity.status());
      } catch (error) {
        res.status(error.status || 500).json({ error: error.message });
      }
    });
  }
  if (typeof reconcileLibrary === 'function') {
    const reconcile = (repair) => (req, res) => {
      try {
        const files = maintenanceFiles(req, true);
        const options = repair
          ? req.body || {}
          : { includeRemovedFolders: req.query.includeRemovedFolders === 'true' };
        const report = reconcileLibrary(files, repair, options);
        const paths = new Set(files.map((file) => dedupScanner._private.urlToRel(file.url)));
        report.staleMetadata = Object.keys(mediaMeta.getAllMediaMeta()).filter(
          (key) => !paths.has(key),
        );
        res.json(report);
      } catch (error) {
        res.status(409).json({ error: error.message });
      }
    };
    router.get('/reconciliation', reconcile(false));
    router.post('/reconciliation/repair', reconcile(true));
    router.post('/reconciliation/index-unindexed', (req, res) => {
      try {
        const files = maintenanceFiles(req, true);
        const pending = new Set(reconcileLibrary(files).unindexed);
        const selected = files.filter((file) => pending.has(file.url));
        if (selected.length) enqueueScan(selected);
        res.json({ started: selected.length > 0, total: selected.length });
      } catch (error) {
        res.status(409).json({ error: error.message });
      }
    });
  }
  if (typeof getOperationHistory === 'function') {
    router.get('/operation-history', (req, res) => {
      if (!isVaultUnlocked(req)) return res.status(403).json({ error: 'Unlock Vault first' });
      try {
        res.json({ operations: getOperationHistory() });
      } catch (error) {
        res.status(500).json({ error: error.message });
      }
    });
  }
  const similarShots = require('./similarShots');
  const scanShots = scanSimilarShots || similarShots.scan;
  const { createBurstKeeper } = require('./burstKeeper');
  let similarState = { state: 'idle', done: 0, total: 0 };
  let similarController;
  let similarLoaded = false;
  const burstKeeper = createBurstKeeper({ mediaDataDir, scoreImage });
  function loadSimilarReport() {
    if (similarLoaded || similarState.state !== 'idle') return;
    const report = similarShots.loadReport(mediaDataDir);
    if (report) similarState = { state: 'complete', ...report };
    similarLoaded = true;
  }
  router.get('/similar-shots', (req, res) => {
    if (!isVaultUnlocked(req)) return res.status(403).json({ error: 'Unlock Vault first' });
    try {
      loadSimilarReport();
    } catch (error) {
      return res.status(500).json({ error: error.message });
    }
    const offset = Number(req.query.offset || 0);
    const limit = Number(req.query.limit || 20);
    if (
      !Number.isInteger(offset) ||
      offset < 0 ||
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 100
    )
      return res.status(400).json({ error: 'Invalid result page' });
    const { groups = [], ...summary } = similarState;
    try {
      res.json({
        ...summary,
        groupCount: groups.length,
        offset,
        groups: burstKeeper.withChoices(groups.slice(offset, offset + limit)),
      });
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  });
  // Which photo of a group to keep (RC-158). A group is named by the url of any
  // of its files, and what counts as a photo of it comes from the scan.
  const findSimilarGroup = (url) => {
    loadSimilarReport();
    return similarState.groups?.find(({ files }) => files.some((file) => file.url === url));
  };
  const NOT_SIMILAR = { error: 'This photo is not in the latest similar shots' };
  if (scoreImage) {
    // Scores at most one photo per call; see compare().
    router.post('/similar-shots/compare', async (req, res) => {
      if (!isVaultUnlocked(req)) return res.status(403).json({ error: 'Unlock Vault first' });
      try {
        const group = findSimilarGroup(req.body?.url);
        if (!group) return res.status(404).json(NOT_SIMILAR);
        res.json(await burstKeeper.compare(group));
      } catch (error) {
        res.status(503).json({ error: `The photos could not be compared: ${error.message}` });
      }
    });
  }
  router.post('/similar-shots/keeper', (req, res) => {
    if (!isVaultUnlocked(req)) return res.status(403).json({ error: 'Unlock Vault first' });
    const { url, keep } = req.body || {};
    if (typeof keep !== 'boolean')
      return res.status(400).json({ error: 'keep must be true or false' });
    try {
      const group = findSimilarGroup(url);
      if (!group || !burstKeeper.choose(group, url, keep)) return res.status(404).json(NOT_SIMILAR);
      res.json({ keeper: burstKeeper.withChoices([group])[0].keeper ?? null });
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  });
  router.post('/similar-shots/cancel', (req, res) => {
    if (!isVaultUnlocked(req)) return res.status(403).json({ error: 'Unlock Vault first' });
    similarController?.abort();
    res.json({ cancelling: similarState.state === 'running' });
  });
  router.post('/similar-shots/scan', (req, res) => {
    try {
      if (similarState.state === 'running')
        return res.status(409).json({ error: 'Scan already running' });
      const threshold = req.body?.threshold ?? 6;
      if (!Number.isInteger(threshold) || threshold < 0 || threshold > 12)
        return res.status(400).json({ error: 'threshold must be an integer from 0 to 12' });
      const files = maintenanceFiles(req);
      similarLoaded = true;
      similarController = new AbortController();
      similarState = { state: 'running', done: 0, total: files.length };
      scanShots(
        files,
        mediaDataDir,
        threshold,
        (progress) => {
          similarState = { state: 'running', ...progress };
        },
        similarController.signal,
        { clipVectorFor, thumbsDir: mediaThumbsDir },
      )
        .then((report) => {
          similarState = { state: 'complete', ...report };
        })
        .catch((error) => {
          similarState = {
            state: similarController.signal.aborted ? 'cancelled' : 'failed',
            error: error.message,
          };
        });
      res.status(202).json(similarState);
    } catch (error) {
      res.status(409).json({ error: error.message });
    }
  });

  router.get(NO_FACE_URL.slice('/api/media'.length), (req, res) => {
    res.set('Content-Type', 'image/svg+xml').set('Cache-Control', 'public, max-age=86400');
    res.send(NO_FACE_SVG);
  });

  if (facesDir) {
    router.use(
      '/face',
      staticFactory(
        facesDir,
        lockedStatic((filename) => {
          const id = path.basename(filename, '.jpg');
          if (vaultStore.isPersonVaulted(id)) return true;
          // Pages request many crops at once, so read only the row behind this
          // one. Without it, nobody can tell whether the crop is from the Vault.
          const isFace = filename.startsWith('face_');
          const row = sqliteStore.readFaceIndexEntity(isFace ? 'faces' : 'persons', id);
          if (!row) return true;
          if (isFace) return vaultStore.isVaulted(vaultStore.relFromUrl(row.mediaUrl));
          return personCoverHidden(id, vaultStore.vaultedFiles(), row.mediaUrls);
        }),
      ),
    );
  }

  // Saved moments of one video (RC-76), whose start frames are thumbnails.
  const momentFrames = (url) =>
    typeof momentAlbums?.entriesForMedia === 'function' ? momentAlbums.entriesForMedia(url) : [];

  // TikTok download cover/avatar thumbnails (lib/mediaMeta.js) — re-hosted
  // locally since TikTok's own CDN URLs for these are signed and expire.
  if (mediaThumbsDir) {
    // While the Vault is locked, only pictures that are known to be of a Library
    // file are shown. Their names do not say what they show, and those of files,
    // faces and moments that are gone stay on disk, so an unknown one may well be
    // from the Vault (RC-205).
    //
    // Whose picture a name is never changes, so that is only worked out once:
    // name of a grid thumbnail -> path of its file. That is another path than
    // the one asked for when a link leads to the file.
    const thumbOwners = new Map();
    const ownedFiles = new Set();
    const ownFrame = (rel, sec, owner = rel) =>
      thumbOwners.set(thumbnailer.thumbFilename(`album-frame:${sec}:${rel}`), owner);
    function ownFile(rel, owner = rel) {
      ownedFiles.add(rel);
      thumbOwners.set(thumbnailer.thumbFilename(rel), owner);
      thumbOwners.set(thumbnailer.thumbFilename(`album:${rel}`), owner);
      thumbOwners.set(cardFilename(rel), owner);
    }
    // Asking for a thumbnail notes its owner, so this is for what was asked for
    // before the server started. It reads the whole library, so not at every miss.
    const OWNERS_RECHECK_MS = 2000;
    let ownersReadAt = null;
    function readThumbOwners() {
      if (ownersReadAt !== null && Math.abs(Date.now() - ownersReadAt) < OWNERS_RECHECK_MS) return;
      ownersReadAt = Date.now();
      const files = [];
      listMediaDir(mediaDataDir, mediaDataDir, files);
      const faces = typeof getAlbumFaces === 'function' ? getAlbumFaces() : {};
      for (const { url, type } of files) {
        const rel = vaultStore.relFromUrl(url);
        if (!rel) continue;
        if (!ownedFiles.has(rel)) ownFile(rel);
        if (type !== 'video') continue;
        for (const { frameSec } of faces[url] || []) ownFrame(rel, frameSec);
        // Frames at saved moments' starts (RC-76) are the same kind of thumbnail.
        for (const { start } of momentFrames(url)) ownFrame(rel, start);
      }
    }

    // What changes is read again after every change to the database.
    let current = null;
    function readCurrent() {
      const token = sqliteStore.changeToken();
      if (current?.token !== token)
        current = {
          token,
          vaulted: vaultStore.vaultedFiles(),
          covers: null,
        };
      return current;
    }
    // Name of a post's cover or its author's avatar -> the files that have it.
    function coverOwners(state) {
      if (state.covers) return state.covers;
      state.covers = new Map();
      for (const [rel, { coverUrl, authorAvatarUrl }] of Object.entries(
        mediaMeta.getSharedMediaMeta(),
      )) {
        for (const url of new Set([coverUrl, authorAvatarUrl])) {
          if (!url) continue;
          const name = path.posix.basename(decodedPath(url));
          if (!state.covers.has(name)) state.covers.set(name, []);
          state.covers.get(name).push(rel);
        }
      }
      return state.covers;
    }
    function isOpenThumb(filename) {
      const state = readCurrent();
      const isOpen = (rel) =>
        !state.vaulted.has(rel) && fs.existsSync(path.join(mediaDataDir, rel));
      if (filename.startsWith('grid-')) {
        if (!thumbOwners.has(filename)) readThumbOwners();
        return thumbOwners.has(filename) && isOpen(thumbOwners.get(filename));
      }
      const owners = coverOwners(state).get(filename) || [];
      // An avatar that a Vault file has too stays hidden.
      return !owners.some((rel) => state.vaulted.has(rel)) && owners.some(isOpen);
    }
    router.use(
      '/media-thumbs',
      staticFactory(
        mediaThumbsDir,
        lockedStatic((filename) => !isOpenThumb(filename)),
      ),
    );

    // Grid thumbnail for a media file — /thumb/<rel> mirrors
    // /media-files/<rel> (same rel, same percent-encoding — see
    // mediaScanner.js's encodedRel), generates-or-reuses a resized JPEG
    // (lib/thumbnailer.js, written into mediaThumbsDir) and redirects to it
    // on the /media-thumbs static mount just above — gated on
    // mediaThumbsDir the same way that mount is, since a thumbnail written
    // there needs it to actually be served. Falls back to redirecting at
    // the original full-res file on any failure (missing file, unsupported
    // extension, generation error) so the client's <img>/<video poster>
    // always resolves to something rather than a broken image.
    // A plain "/thumb/*" wildcard isn't valid under Express 5's
    // path-to-regexp — a bare trailing "*" needs a name (e.g. "*splat")
    // there, and even named it hands back an array of decoded segments,
    // which would need re-joining/re-encoding to recover encodedRel below.
    // A regex route sidesteps both: capture group 1 is the raw (still
    // percent-encoded) rest-of-path, exactly like req.params[0] would be
    // under Express 4.
    router.get(/^\/thumb\/(.+)$/, async (req, res) => {
      const encodedRel = req.params[0] || '';
      const fallback = () => res.redirect(302, `/media-files/${encodedRel}`);

      let rel;
      try {
        rel = decodeURIComponent(encodedRel);
      } catch {
        return res.status(400).json({ error: 'invalid path' });
      }

      if (!isVaultUnlocked(req) && vaultStore.isVaulted(path.posix.normalize('/' + rel).slice(1))) {
        return res.status(403).json({ error: 'vault locked' });
      }

      const absPath = path.join(mediaDataDir, rel);
      const resolvedRoot = path.resolve(mediaDataDir) + path.sep;
      if (!path.resolve(absPath).startsWith(resolvedRoot)) {
        return res.status(400).json({ error: 'invalid path' });
      }
      const ext = path.extname(absPath).toLowerCase();
      const type = mediaExts.get(ext);
      if (!type || !fs.existsSync(absPath)) return fallback();

      // The startsWith check above only guards absPath's own literal
      // segments — a symlink living inside mediaDataDir but pointing
      // outside it would still pass, since the symlink itself is "in
      // bounds" even though what it resolves to isn't. realpathSync follows
      // symlinks all the way down, so this re-checks the *actual* target
      // against the *actual* (also symlink-resolved) root before handing
      // anything to sharp/ffmpeg.
      let realAbsPath;
      try {
        const realRoot = fs.realpathSync(mediaDataDir) + path.sep;
        realAbsPath = fs.realpathSync(absPath);
        if (!realAbsPath.startsWith(realRoot)) {
          return res.status(400).json({ error: 'invalid path' });
        }
      } catch {
        return fallback();
      }

      let frame = null;
      if (req.query.frame !== undefined) {
        if (
          req.query.full !== '1' ||
          type !== 'video' ||
          typeof req.query.frame !== 'string' ||
          !/^(?:0|[1-9]\d*)(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(req.query.frame)
        )
          return res.status(400).json({ error: 'invalid frame' });
        frame = Number(req.query.frame);
        // Only times something already points at: a face-indexed frame, or
        // the start of a saved moment (RC-76). Arbitrary times would let any
        // caller make the server render and store thumbnails at will.
        const mediaUrl = `/media-files/${rel.split('/').map(encodeURIComponent).join('/')}`;
        const indexed =
          typeof getAlbumFaces === 'function' &&
          (getAlbumFaces()[mediaUrl] || []).some((face) => face.frameSec === frame);
        if (
          !Number.isFinite(frame) ||
          frame > 1000000 ||
          !(indexed || momentFrames(mediaUrl).some((entry) => entry.start === frame))
        )
          return res.status(400).json({ error: 'frame is not indexed' });
      }
      const owner = path
        .relative(fs.realpathSync(mediaDataDir), realAbsPath)
        .split(path.sep)
        .join('/');
      ownFile(rel, owner);
      if (frame !== null) ownFrame(rel, frame, owner);
      // Cards ask with ?card=1. Until a file has its picture they get the square one.
      if (showCardPictures && req.query.card === '1') {
        const cardUrl = cardPictureUrl(realAbsPath, rel, mediaThumbsDir);
        if (cardUrl) return res.redirect(302, cardUrl);
      }
      const thumbUrl = await thumbnailer.getOrCreateThumb(
        realAbsPath,
        rel,
        type,
        mediaThumbsDir,
        req.query.full === '1',
        frame,
      );
      if (thumbUrl) return res.redirect(302, thumbUrl);
      if (frame !== null) return res.status(404).json({ error: 'frame unavailable' });
      fallback();
    });
  }

  // Clamp to sane bounds so a bogus/huge ?limit= can't force a giant
  // response or (with limit=0) an infinite "load more" loop client-side.
  const DEFAULT_PAGE_SIZE = 60;
  const MAX_PAGE_SIZE = 200;
  const MAX_DETAIL_URLS = 20;
  const MAX_SEEN_WITH = 30;
  // One file as the lists return it: url, type and its captured metadata,
  // keyed like mediaScanner.js by the decoded path in the media directory.
  function mediaFileOf(url, allMeta) {
    let decodedUrl = url;
    try {
      decodedUrl = decodeURIComponent(url);
    } catch {
      // malformed percent-encoding — fall back to the raw url
    }
    const type = mediaExts.get(path.extname(decodedUrl).toLowerCase()) || 'image';
    const rel = decodedUrl.startsWith('/media-files/')
      ? decodedUrl.slice('/media-files/'.length)
      : null;
    return mediaMeta.applyMediaMeta({ url, type }, rel ? allMeta[rel] : null);
  }

  const REVIEW_FILTERS = ['unreviewed', 'reviewed', 'all'];
  const matchesReview = (person, filter) =>
    filter === 'all' || Boolean(person.qualityReviewedAt) === (filter === 'reviewed');

  function parsePageParams(req) {
    const limit = Math.min(
      MAX_PAGE_SIZE,
      Math.max(1, Number.parseInt(req.query.limit, 10) || DEFAULT_PAGE_SIZE),
    );
    const offset = Math.max(0, Number.parseInt(req.query.offset, 10) || 0);
    return { limit, offset };
  }

  // When a file reached Rollcall, which can be long after it was posted.
  const arrivedAt = (file) => file.provenance?.arrivedAt;

  function sortMediaFiles(files, sort) {
    if (sort === undefined) return files;
    if (!new Set(['date-desc', 'date-asc', 'added', 'name', 'person']).has(sort)) return null;
    const sorted = files.slice();
    // scanMediaDir's contract is newest-first using post date with mtime as
    // its fallback. Reversing preserves that fallback for local files which
    // intentionally do not expose an internal mtime field in the API.
    if (sort === 'date-asc') sorted.reverse();
    else if (sort === 'added') {
      // Files whose arrival is not known go last, still newest first.
      sorted.sort((a, b) => (arrivedAt(b) || 0) - (arrivedAt(a) || 0));
    } else if (sort === 'person') {
      const label = ({ author }) => author?.handle || author?.name || 'Unknown';
      sorted.sort((a, b) => label(a).localeCompare(label(b)));
    } else if (sort === 'name') {
      sorted.sort((a, b) => {
        let aName = a.url.split('/').pop() || a.url;
        let bName = b.url.split('/').pop() || b.url;
        try {
          aName = decodeURIComponent(aName);
        } catch {
          /* use raw name */
        }
        try {
          bName = decodeURIComponent(bName);
        } catch {
          /* use raw name */
        }
        return aName.localeCompare(bName);
      });
    }
    return sorted;
  }

  // Sorts by size or duration. Files where it is not known go last.
  function sortByNumber(files, sort) {
    const [key, direction] = sort.split('-');
    const known = files.filter((file) => Number.isFinite(file[key]));
    known.sort((a, b) => (direction === 'asc' ? a[key] - b[key] : b[key] - a[key]));
    return [...known, ...files.filter((file) => !Number.isFinite(file[key]))];
  }

  // Lightweight, unpaginated list for the person pickers ("Merge into…",
  // "Move to…") —
  // /persons is deliberately paginated/clamped (see parsePageParams) so a
  // UI browsing the persons grid never has to render everyone at once,
  // but that means the currently-loaded page is *not* the full person
  // list once pagination is in play, and merge needs to target anyone,
  // not just whoever happens to be on screen. Return only the picker fields
  // and the slug for callers that link to profiles.
  router.get('/persons-names', (req, res) => {
    try {
      const vaultRels = isVaultUnlocked(req)
        ? new Set()
        : new Set(vaultStore.list().map((item) => item.storageName));
      res.json({
        persons: (req.query.albumBrowse === '1' && isVaultUnlocked(req)
          ? getPersons()
          : libraryPeople(req)
        ).map((p) => ({
          id: p.id,
          name: p.name,
          slug: p.slug,
          faceUrl:
            vaultRels.size && personCoverHidden(p.id, vaultRels, p.mediaUrls)
              ? null
              : p.faceUrl || null,
          count: p.count,
        })),
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // A private download can belong to a person before indexing catches up.
  // Group these paths in one pass instead of reading the Vault for each person.
  function unlockedAlbumPeople() {
    const captured = new Map();
    for (const [rel, item] of vaultStore.vaultedFiles()) {
      for (const id of item.personIds || []) {
        if (!captured.has(id)) captured.set(id, new Set());
        captured.get(id).add(vaultStore.urlFromRel(rel));
      }
    }
    return getPersons().map((person) => {
      const urls = captured.get(person.id);
      if (!urls) return person;
      return { ...person, mediaUrls: [...new Set([...(person.mediaUrls || []), ...urls])] };
    });
  }

  // Count the same visible files as the album gallery (RC-199).
  router.get('/frequent-people', (req, res) => {
    try {
      fs.accessSync(mediaDataDir, fs.constants.R_OK);
      const files = [];
      listMediaDir(mediaDataDir, mediaDataDir, files);
      const unlocked = isVaultUnlocked(req);
      const vaultRels = unlocked ? new Set() : vaultStore.vaultedFiles();
      const shown = new Set(
        files.map(({ url }) => url).filter((url) => !vaultRels.has(vaultStore.relFromUrl(url))),
      );
      const people = (unlocked ? unlockedAlbumPeople() : libraryPeople(req))
        .map((person) => ({
          person,
          count: new Set(person.mediaUrls).intersection(shown).size,
        }))
        .filter(({ count }) => count >= MIN_FREQUENT_FILES)
        .sort((a, b) => b.count - a.count || a.person.id.localeCompare(b.person.id))
        .slice(0, MAX_FREQUENT_PEOPLE);
      res.json({
        people: people.map(({ person: { id, name, faceUrl, mediaUrls }, count }) => ({
          id,
          name,
          faceUrl: personCoverHidden(id, vaultRels, mediaUrls) ? null : faceUrl || null,
          count,
        })),
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  function faceStates() {
    const coverage = getFaceCoverage();
    const indexed = new Set(coverage.indexed);
    const detected = new Set(coverage.detected);
    return (url) => (detected.has(url) ? 'faces' : indexed.has(url) ? 'no-faces' : 'unscanned');
  }

  // Both the album cards and the gallery use the stored definition.
  function collectionPredicate(filters, query, vaultUnlocked, faceState) {
    const { date, tag, coverage, vault, type, minMb, maxMb } = filters;
    const matchesDate = datePredicate(date, query.dateOffset, query.timeZone);
    const bytes = (mb) => (mb == null ? undefined : String(Math.round(mb * 1024 * 1024)));
    const inSizeRange = rangePredicate({ min: bytes(minMb), max: bytes(maxMb) }, 'min', 'max');
    const search = (filters.search || '').trim().toLowerCase();
    return (file) =>
      (vaultUnlocked || !file.vaultId) &&
      (vault !== 'vaulted' || file.vaultId) &&
      (vault !== 'unvaulted' || !file.vaultId) &&
      (!type || file.type === type) &&
      matchesDate(file.createdAt) &&
      inSizeRange(file.size) &&
      (!tag || hasTag(file.description, tag)) &&
      (!coverage || faceState(file.url) === coverage) &&
      matchesMediaSearch(file, search, ocrText);
  }

  // Collections save a composable Library query, never a frozen list of
  // files. New matching downloads therefore appear automatically when the
  // collection is reopened.
  if (typeof getSavedCollections === 'function') {
    router.get('/collections', (req, res) => {
      try {
        const collections = getSavedCollections();
        if (req.query.withCounts !== '1') return res.json({ collections });
        // Count every saved query against one media snapshot. A locked Vault
        // returns no count for Vault albums, matching /media-list's gate.
        fs.accessSync(mediaDataDir, fs.constants.R_OK);
        const files = [];
        listMediaDir(mediaDataDir, mediaDataDir, files);
        const mediaFiles = vaultStore.decorate(files);
        const vaultUnlocked = isVaultUnlocked(req);
        let coverageState;
        const faceState = (url) => (coverageState ??= faceStates())(url);
        const counts = {};
        const recentOrders = {};
        const sizes = {};
        for (const collection of collections) {
          const filters = collection.filters || {};
          if (filters.vault === 'vaulted' && !vaultUnlocked) {
            counts[collection.id] = null;
            recentOrders[collection.id] = null;
            sizes[collection.id] = null;
            continue;
          }
          const matchingFiles = mediaFiles.filter(
            collectionPredicate(filters, req.query, vaultUnlocked, faceState),
          );
          counts[collection.id] = matchingFiles.length;
          sizes[collection.id] = matchingFiles.reduce((sum, file) => sum + (file.size || 0), 0);
          recentOrders[collection.id] = matchingFiles.length
            ? mediaFiles.indexOf(matchingFiles[0])
            : null;
        }
        res.json({ collections, counts, recentOrders, sizes });
      } catch (err) {
        res.status(500).json({ error: err.message });
      }
    });
  }
  if (typeof saveCollection === 'function') {
    router.post('/collections', (req, res) => {
      try {
        const collection = saveCollection(req.body?.name, req.body?.filters);
        if (!collection) return res.status(400).json({ error: 'valid name and filters required' });
        res.status(201).json({ collection });
      } catch (err) {
        res.status(500).json({ error: err.message });
      }
    });
  }
  if (typeof updateSavedCollection === 'function') {
    router.put('/collections/:id', (req, res) => {
      try {
        const collection = updateSavedCollection(req.params.id, req.body?.name, req.body?.filters);
        if (collection === null)
          return res.status(400).json({ error: 'valid name and filters required' });
        if (!collection) return res.status(404).json({ error: 'not found' });
        res.json({ collection });
      } catch (err) {
        res.status(500).json({ error: err.message });
      }
    });
  }
  if (typeof deleteSavedCollection === 'function') {
    router.delete('/collections/:id', (req, res) => {
      try {
        if (!deleteSavedCollection(req.params.id))
          return res.status(404).json({ error: 'not found' });
        res.json({ ok: true });
      } catch (err) {
        res.status(500).json({ error: err.message });
      }
    });
  }

  if (momentAlbums) {
    registerMomentAlbumRoutes(router, {
      store: momentAlbums,
      libraryFiles: () => {
        const files = [];
        listMediaDir(mediaDataDir, mediaDataDir, files);
        return files;
      },
      isVaultUnlocked,
    });
  }

  if (fileAlbums) {
    registerFileAlbumRoutes(router, {
      store: fileAlbums,
      visibleFiles: (req) => {
        const files = [];
        listMediaDir(mediaDataDir, mediaDataDir, files);
        const unlocked = isVaultUnlocked(req);
        return vaultStore.decorate(files).filter((file) => unlocked || !file.vaultId);
      },
      isVaultUnlocked,
    });
  }

  if (watchPositions) {
    registerWatchPositionRoutes(router, {
      store: watchPositions,
      mediaDataDir,
      mediaExts,
      isVaultUnlocked,
    });
  }

  if (pickPhotos) {
    registerPhotoSetRoutes(router, {
      mediaDataDir,
      mediaExts,
      pickPhotos,
      pickImportPhotos,
      isVaultUnlocked,
      enqueueScan,
      validateUploadedMedia,
      uploadSource,
      trashPhotos,
    });
  }

  // How good one library image is (RC-157), measured on request. A Vault image
  // answers like a missing one while locked, and so does any name that is not
  // the file's own: the Vault is keyed by that name, so a symlink or other
  // letter case would get around the lock, or lead out of the library.
  if (scoreImage) {
    router.get('/image-quality', async (req, res) => {
      const rel = vaultStore.relFromUrl(req.query.url);
      if (!rel || mediaExts.get(path.extname(rel).toLowerCase()) !== 'image')
        return res.status(400).json({ error: 'url must be a library image' });
      const file = path.join(mediaDataDir, rel);
      const isFound = () => {
        if (vaultStore.isVaulted(rel) && !isVaultUnlocked(req)) return false;
        try {
          const own = path.join(fs.realpathSync.native(mediaDataDir), rel);
          return fs.realpathSync.native(file) === own;
        } catch {
          return false;
        }
      };
      try {
        if (!isFound()) return res.status(404).json({ error: 'image not found' });
        res.json(await scoreImage(file));
      } catch (err) {
        res.status(500).json({ error: err.message });
      }
    });
  }

  // Reverse lookup for the lightbox's metadata panel: which persons does
  // this one media file's faces belong to. faceIndexer.js only tracks the
  // forward direction (person.mediaUrls), so this scans every person's
  // mediaUrls for an exact match rather than adding a second index.
  // VideoTimeline now calls this for every video opened in the viewer, so it
  // is on a hot path: the full person scan is a known cost, and a
  // faces-by-mediaUrl lookup is the fix if it gets slow.
  // Read individual detections only for visible matches when the video
  // timeline requests them.
  router.get('/media-faces', (req, res) => {
    try {
      const { url } = req.query;
      if (!url || typeof url !== 'string') {
        return res.status(400).json({ error: 'url required' });
      }
      if (!isVaultUnlocked(req) && vaultStore.isVaulted(vaultStore.relFromUrl(url))) {
        return res.status(403).json({ error: 'Vault locked' });
      }
      const vaultRels = isVaultUnlocked(req)
        ? new Set()
        : new Set(vaultStore.list().map((item) => item.storageName));
      const persons = (isVaultUnlocked(req) ? getPersons() : libraryPeople(req))
        .filter((p) => (p.mediaUrls || []).includes(url))
        .map((p) => ({
          id: p.id,
          name: p.name,
          slug: p.slug,
          faceUrl:
            vaultRels.size && personCoverHidden(p.id, vaultRels, p.mediaUrls) ? null : p.faceUrl,
          // Added by hand, so it can be undone from the viewer.
          ...(p.hasLinkedMedia &&
            isVaultUnlocked(req) &&
            sqliteStore.readFaceIndexEntity('persons', p.id)?.linkedMediaUrls?.includes(url) && {
              linked: true,
            }),
        }));
      if (req.query.timeline === '1') {
        const detections = persons.flatMap(({ id }) =>
          (getPersonWithFaces(id)?.faces || [])
            .filter(
              (face) =>
                face.mediaUrl === url && Number.isFinite(face.frameSec) && face.frameSec >= 0,
            )
            .map(({ frameSec, cropUrl }) => ({ personId: id, frameSec, cropUrl })),
        );
        detections.sort((a, b) => a.frameSec - b.frameSec);
        return res.json({ persons, detections });
      }
      res.json({ persons });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // "Possible duplicates" nudge for the People tab — see
  // getDuplicatePersonSuggestions()'s own docstring in faceIndexer.js for
  // why this only ever suggests, never auto-merges.
  router.get('/duplicate-persons', (req, res) => {
    try {
      const hidden = new Set(vaultStore.listPeople().map(({ id }) => id));
      if (!isVaultUnlocked(req)) {
        const onlyVault = vaultStore.onlyVaultMedia();
        for (const { id, mediaUrls } of getPersons()) if (onlyVault(mediaUrls)) hidden.add(id);
      }
      const result = getDuplicatePersonSuggestions({ hidden });
      const suggestions = result.suggestions?.filter(
        ({ personA, personB }) => !hidden.has(personA.id) && !hidden.has(personB.id),
      );
      res.json({ ...result, suggestions });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });
  // A person picker's shortlist: the people who look most like this one.
  // Hidden people are left out exactly as /duplicate-persons does, and a
  // person the caller can't see at all is a 404, not an empty list.
  if (typeof getMergeSuggestions === 'function') {
    router.get('/persons/:id/merge-suggestions', (req, res) => {
      try {
        const visible = new Set(libraryPeople(req).map(({ id }) => id));
        if (!visible.has(req.params.id)) return res.status(404).json({ error: 'not found' });
        const vaultRels = isVaultUnlocked(req)
          ? new Set()
          : new Set(vaultStore.list().map((item) => item.storageName));
        const suggestions = getMergeSuggestions(req.params.id)
          .filter(({ id }) => visible.has(id))
          .map(({ id, name, faceUrl, faceCount, confidence }) => ({
            id,
            name,
            faceUrl: vaultRels.size && personCoverHidden(id, vaultRels) ? null : faceUrl || null,
            count: faceCount,
            confidence,
          }));
        res.json({ suggestions });
      } catch (err) {
        res.status(500).json({ error: err.message });
      }
    });
  }
  // Sample faces for deciding on one merge. While the Vault is locked, faces
  // from its files are not compared, so neither crops nor counts show them.
  if (typeof getMatchEvidence === 'function') {
    router.get('/persons/:id/compare/:otherId', (req, res) => {
      try {
        const { id, otherId } = req.params;
        if (id === otherId) return res.status(400).json({ error: 'two different people required' });
        const people = isVaultUnlocked(req) ? getPersons() : libraryPeople(req);
        const visible = new Set(people.map((person) => person.id));
        if (!visible.has(id) || !visible.has(otherId)) {
          return res.status(404).json({ error: 'not found' });
        }
        const vaultRels = isVaultUnlocked(req)
          ? new Set()
          : new Set(vaultStore.list().map((item) => item.storageName));
        const hiddenFile = (url) => vaultRels.has(vaultStore.relFromUrl(url));
        res.json(getMatchEvidence(id, otherId, { hiddenFile }));
      } catch (err) {
        res.status(500).json({ error: err.message });
      }
    });
  }
  // People whose faces do not all look alike, for Review. While the Vault is
  // locked, faces from its files are not compared or counted.
  if (typeof getMixedGroups === 'function') {
    router.get('/mixed-groups', async (req, res) => {
      const review = req.query.qualityReview ?? 'unreviewed';
      if (!REVIEW_FILTERS.includes(review)) {
        return res
          .status(400)
          .json({ error: 'qualityReview must be unreviewed, reviewed, or all' });
      }
      try {
        const unlocked = isVaultUnlocked(req);
        const vaultRels = new Set(
          unlocked ? [] : vaultStore.list().map((item) => item.storageName),
        );
        const people = libraryPeople(req).filter((person) => matchesReview(person, review));
        const byId = new Map(people.map((person) => [person.id, person]));
        const groups = await getMixedGroups(people, {
          hiddenFile: (url) => vaultRels.has(vaultStore.relFromUrl(url)),
        });
        // Comparing everyone takes a while, and the Vault may have been locked since.
        if (unlocked && !isVaultUnlocked(req)) {
          return res.status(403).json({ error: 'Vault locked' });
        }
        const { limit, offset } = parsePageParams(req);
        res.json({
          groups: groups.slice(offset, offset + limit).map(({ personId, ...group }) => {
            const { id, name, slug, faceUrl, qualityReviewedAt } = byId.get(personId);
            const coverHidden = vaultRels.size && personCoverHidden(id, vaultRels);
            return {
              person: {
                id,
                name,
                slug,
                faceUrl: coverHidden ? null : faceUrl || null,
                qualityReviewedAt: qualityReviewedAt || null,
              },
              ...group,
            };
          }),
          total: groups.length,
          offset,
          limit,
        });
      } catch (err) {
        res.status(500).json({ error: err.message });
      }
    });
  }
  if (typeof dismissDuplicatePersonSuggestion === 'function') {
    router.post('/duplicate-persons/dismiss', (req, res) => {
      const { personAId, personBId } = req.body || {};
      if (typeof personAId !== 'string' || typeof personBId !== 'string') {
        return res.status(400).json({ error: 'personAId and personBId required' });
      }
      const ok = dismissDuplicatePersonSuggestion(personAId, personBId);
      if (ok) onInboxReviewed();
      res.json({ ok });
    });
  }

  router.get('/persons', (req, res) => {
    let matchesDate;
    try {
      matchesDate = datePredicate(req.query.date, req.query.dateOffset, req.query.timeZone);
    } catch (err) {
      return res.status(400).json({ error: err.message });
    }
    try {
      let all = libraryPeople(req);
      if (req.query.date) {
        const allMeta = mediaMeta.getAllMediaMeta();
        all = all.filter((person) => matchesDate(personLatestMediaAt(person, allMeta)));
      }
      // req.query.search is an array when the query string repeats the
      // key (?search=a&search=b) — .trim() on that throws, so validate
      // the type first rather than letting it fall through to a 500.
      if (req.query.search !== undefined && typeof req.query.search !== 'string') {
        return res.status(400).json({ error: 'search must be a single string value' });
      }
      const search = (req.query.search || '').trim().toLowerCase();
      if (search) {
        all = all.filter((p) => (p.name || '').toLowerCase().includes(search));
      }
      // minCount lets the UI hide singleton persons — mostly DBSCAN
      // noise (see rebuildPersons()) surfaced as their own person
      // instead of being dropped. Real, but often clutter next to
      // actual repeat-appearance persons; opt-in via the query param
      // rather than dropping them from the index or the API by default.
      // Someone added by hand is never noise, however few faces they have.
      if (req.query.minCount !== undefined) {
        const minCount = Number(req.query.minCount);
        if (!Number.isFinite(minCount)) {
          return res.status(400).json({ error: 'minCount must be a number' });
        }
        const keepLinked = isVaultUnlocked(req);
        all = all.filter((p) => (p.count || 0) >= minCount || (keepLinked && p.hasLinkedMedia));
      }
      // Opt-in, same shape as minCount above — the People toolbar's
      // "Favorites only" checkbox.
      if (req.query.favoritesOnly === 'true') {
        all = all.filter((p) => p.favorite);
      }
      const unlocked = isVaultUnlocked(req);
      const share = unlocked ? vaultStore.vaultShare() : null;
      // 'only' keeps the people who exist only in the Vault and 'hide' drops
      // them. libraryPeople() already hides them while it is locked.
      if (req.query.vault === 'only') {
        if (!unlocked) return res.status(403).json({ error: 'Vault locked' });
        all = all.filter((p) => share(p.mediaUrls) === 'all');
      } else if (req.query.vault === 'hide') {
        if (unlocked) all = all.filter((p) => share(p.mediaUrls) !== 'all');
      } else if (req.query.vault !== undefined) {
        return res.status(400).json({ error: "vault must be 'only' or 'hide'" });
      }
      // The Unknown people inbox is deliberately based on name provenance,
      // rather than a fragile "Person N" text match in the browser. This
      // also keeps its pagination and total count authoritative.
      if (req.query.unidentified === 'true') {
        all = all.filter((p) => p.isUnidentified);
      } else if (req.query.unidentified !== undefined && req.query.unidentified !== 'false') {
        return res.status(400).json({ error: "unidentified must be 'true' or 'false'" });
      }
      if (req.query.qualityReview !== undefined) {
        if (!REVIEW_FILTERS.includes(req.query.qualityReview)) {
          return res
            .status(400)
            .json({ error: 'qualityReview must be unreviewed, reviewed, or all' });
        }
        all = all.filter((p) => matchesReview(p, req.query.qualityReview));
      }
      // Default order is whatever rebuildPersons() built (roughly each
      // handle's first-encountered-face order, not a real sort) — opt-in
      // rather than always-on so an existing client relying on that order
      // (or on it being stable enough to page through) doesn't silently
      // reshuffle out from under it.
      if (req.query.sort === 'count') {
        all = [...all].sort((a, b) => (b.count || 0) - (a.count || 0));
      } else if (req.query.sort === 'latest') {
        const allMeta = mediaMeta.getAllMediaMeta();
        all = [...all].sort(
          (a, b) => personLatestMediaAt(b, allMeta) - personLatestMediaAt(a, allMeta),
        );
      } else if (req.query.sort === 'added') {
        // People with only pre-tracking files tie at 0 and fall back to
        // latest-media order, so they stay in a meaningful order at the end.
        const allMeta = mediaMeta.getAllMediaMeta();
        all = [...all].sort(
          (a, b) =>
            personLatestArrivalAt(b, allMeta) - personLatestArrivalAt(a, allMeta) ||
            personLatestMediaAt(b, allMeta) - personLatestMediaAt(a, allMeta),
        );
      } else if (req.query.sort !== undefined) {
        return res.status(400).json({ error: "sort must be 'count', 'latest' or 'added'" });
      }
      const { limit, offset } = parsePageParams(req);
      const page = all.slice(offset, offset + limit);
      let persons;
      if (unlocked) {
        // Never sent while locked: it would tell which people have Vault files.
        persons = page.map((p) => ({ ...p, vaultShare: share(p.mediaUrls) || undefined }));
      } else {
        const vaultRels = new Set(vaultStore.list().map((item) => item.storageName));
        // Only the returned page is checked: a mixed person's cover check
        // reads their faces.
        persons = page.map(({ hasLinkedMedia: _, ...p }) =>
          vaultRels.size
            ? {
                ...p,
                mediaUrls: visibleMediaUrls(req, p.mediaUrls || []),
                ...(personCoverHidden(p.id, vaultRels) && { faceUrl: null }),
              }
            : p,
        );
      }
      res.json({
        persons,
        total: all.length,
        offset,
        limit,
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  if (typeof setPersonQualityReviewed === 'function') {
    router.post('/persons/:id/quality-review', (req, res) => {
      if (personLocked(req, req.params.id)) {
        return res.status(403).json({ error: 'Vault locked' });
      }
      if (typeof req.body?.reviewed !== 'boolean') {
        return res.status(400).json({ error: 'reviewed must be boolean' });
      }
      try {
        if (!setPersonQualityReviewed(req.params.id, req.body.reviewed)) {
          return res.status(404).json({ error: 'Person not found' });
        }
        onInboxReviewed();
        res.json({ success: true, reviewed: req.body.reviewed });
      } catch (err) {
        res.status(500).json({ error: err.message });
      }
    });
  }

  // Who has a face in the same files, with those files. While the Vault is
  // locked, neither its files nor people found only there count.
  if (typeof getSeenTogether === 'function') {
    router.get('/persons/:id/seen-with', (req, res) => {
      try {
        const { id } = req.params;
        if (personLocked(req, id)) return res.status(403).json({ error: 'Vault locked' });
        if (!sqliteStore.readFaceIndexEntity('persons', id)) {
          return res.status(404).json({ error: 'Person not found' });
        }
        const unlocked = isVaultUnlocked(req);
        const vaultRels = new Set(
          unlocked ? [] : vaultStore.list().map((item) => item.storageName),
        );
        const visible = unlocked ? getPersons() : libraryPeople(req);
        const byId = new Map(visible.map((person) => [person.id, person]));
        const allMeta = mediaMeta.getSharedMediaMeta();
        const people = [...getSeenTogether(id)]
          .map(([otherId, urls]) => ({
            person: byId.get(otherId),
            urls: visibleMediaUrls(req, urls),
          }))
          .filter(({ person, urls }) => person && urls.length)
          .sort(
            (a, b) =>
              b.urls.length - a.urls.length ||
              String(a.person.name).localeCompare(String(b.person.name)),
          );
        res.json({
          total: people.length,
          people: people.slice(0, MAX_SEEN_WITH).map(({ person, urls }) => ({
            id: person.id,
            name: person.name,
            slug: person.slug,
            faceUrl:
              vaultRels.size && personCoverHidden(person.id, vaultRels)
                ? null
                : person.faceUrl || null,
            count: urls.length,
            files: vaultStore.decorate(
              urls
                .sort((a, b) => mediaUpdatedAt(b, allMeta) - mediaUpdatedAt(a, allMeta))
                .slice(0, MAX_PAGE_SIZE)
                .map((url) => mediaFileOf(url, allMeta)),
            ),
          })),
        });
      } catch (err) {
        res.status(500).json({ error: err.message });
      }
    });
  }

  // Faces of one person that may be someone else, and what to do with them.
  // While the Vault is locked, faces from its files are neither shown nor moved.
  if (typeof splitPerson === 'function') {
    const hiddenFiles = (req) => {
      if (isVaultUnlocked(req)) return () => false;
      const rels = new Set(vaultStore.list().map((item) => item.storageName));
      return (url) => rels.has(vaultStore.relFromUrl(url));
    };
    const requestedFaces = (req) => {
      const ids = req.body?.faceIds;
      const valid =
        Array.isArray(ids) && ids.length && ids.every((id) => id && typeof id === 'string');
      return valid ? ids : null;
    };

    router.get('/persons/:id/split-suggestions', (req, res) => {
      if (personLocked(req, req.params.id)) return res.status(403).json({ error: 'Vault locked' });
      try {
        const result = getSplitSuggestions(req.params.id, { hiddenFile: hiddenFiles(req) });
        if (!result) return res.status(404).json({ error: 'Person not found' });
        // The files of the looks, to look at and to delete. Those of a locked
        // Vault are in no look.
        const urls = new Set(
          result.looks.flatMap(({ faces = [] }) => faces).map((f) => f.mediaUrl),
        );
        if (!urls.size) return res.json(result);
        const metadata = mediaMeta.getSharedMediaMeta();
        const media = [...urls].map((url) => mediaFileOf(url, metadata));
        res.json({ ...result, media: vaultStore.decorate(media) });
      } catch (err) {
        res.status(500).json({ error: err.message });
      }
    });

    router.post('/persons/:id/keep-faces', (req, res) => {
      if (personLocked(req, req.params.id)) return res.status(403).json({ error: 'Vault locked' });
      const faceIds = requestedFaces(req);
      const { keep = true } = req.body || {};
      if (!faceIds || typeof keep !== 'boolean') {
        return res.status(400).json({ error: 'faceIds required, and keep must be boolean' });
      }
      try {
        if (!keepFaces(req.params.id, faceIds, keep, { hiddenFile: hiddenFiles(req) })) {
          return res.status(409).json({ error: 'These faces have changed. Refresh and try again' });
        }
        res.json({ success: true });
      } catch (err) {
        res.status(500).json({ error: err.message });
      }
    });

    router.post('/persons/:id/split', (req, res) => {
      const { name = '', personId } = req.body || {};
      if (personLocked(req, req.params.id) || (personId && personLocked(req, personId))) {
        return res.status(403).json({ error: 'Vault locked' });
      }
      const faceIds = requestedFaces(req);
      if (!faceIds) return res.status(400).json({ error: 'faceIds required' });
      if (typeof name !== 'string' || (personId !== undefined && typeof personId !== 'string')) {
        return res.status(400).json({ error: 'name and personId must be text' });
      }
      try {
        const result = splitPerson(req.params.id, faceIds, {
          name: name.trim(),
          targetId: personId,
          hiddenFile: hiddenFiles(req),
        });
        if (!result.ok) return res.status(result.status).json({ error: result.error });
        onInboxReviewed();
        res.status(personId ? 200 : 201).json({ person: result.person, moved: result.moved });
      } catch (err) {
        res.status(500).json({ error: err.message });
      }
    });
  }

  // Person detail page (web/src/routes/person/[id]) — everything that page needs
  // in one call: the person plus their mediaUrls resolved to {url, type}
  // pairs (mediaUrls on the person object is bare URLs; the client needs
  // to know image vs video to pick <img> vs <video>).
  router.get('/persons/:id', async (req, res) => {
    try {
      const route = req.query.by === 'path' ? resolvePath(req.params.id) : null;
      const id = route?.id ?? req.params.id;
      const vaulted = vaultStore.isPersonVaulted(id);
      const vaultUnlocked = isVaultUnlocked(req);
      // A slug is a guessable name, unlike a generated ID. Answer a locked
      // slug lookup exactly like an unknown one so it cannot confirm that a
      // vaulted person exists.
      const locked = personLocked(req, id);
      if (locked && id !== req.params.id)
        return res.status(404).json({ error: 'Person not found' });
      if (locked) return res.status(403).json({ error: 'Vault locked' });
      const person = getPersonWithFaces(id);
      if (!person) return res.status(404).json({ error: 'Person not found' });
      // Read-only here, so the person page's back-to-back page requests
      // share one parsed copy instead of re-reading it per page (RC-63).
      const allMeta = mediaMeta.getSharedMediaMeta();
      const { limit, offset } = parsePageParams(req);
      const allUrls = vaulted
        ? [...new Set([...(person.mediaUrls || []), ...vaultStore.personMediaUrls(person.id)])]
        : person.mediaUrls || [];
      // Hydrate every one of this person's files (not just the requested
      // page) — a ?tag= filter and the aggregate tag list below both need
      // to see descriptions across all of them, not whatever page happens
      // to be loaded. Still cheap: a person's own media is a small slice
      // of the whole library, unlike /media-list's full-library scan.
      const allFiles = allUrls.map((url) => mediaFileOf(url, allMeta));
      // person.mediaUrls is in indexing order, not post-date order, so unlike
      // the library scan it isn't newest-first already — sortMediaFiles's
      // date-desc/date-asc rely on that contract, so establish it here.
      const dated = allFiles.map((file) => ({ file, at: mediaUpdatedAt(file.url, allMeta) }));
      dated.sort((a, b) => b.at - a.at);
      allFiles.splice(0, allFiles.length, ...dated.map((entry) => entry.file));
      const personFiles = vaultStore
        .decorate(allFiles)
        .filter((file) => vaultUnlocked || !file.vaultId);
      const visibleUrls = new Set(personFiles.map((file) => file.url));
      const tags = collectTagCounts(personFiles);
      if (req.query.tag !== undefined && typeof req.query.tag !== 'string') {
        return res.status(400).json({ error: 'tag must be a single string value' });
      }
      const tag = req.query.tag;
      let matched = tag ? personFiles.filter((f) => hasTag(f.description, tag)) : personFiles;
      matched = sortMediaFiles(matched, req.query.sort);
      if (!matched) {
        return res.status(400).json({
          error: 'sort must be one of: date-desc, date-asc, name',
        });
      }
      const total = matched.length;
      // The page sorts and filters by size itself, since it loads every file.
      const files = await withRatios(
        matched
          .slice(offset, offset + limit)
          .map((file) => ({ ...file, size: mediaSize(file.url) })),
      );
      const hidesVaultFiles = !vaultUnlocked && personFiles.length !== allFiles.length;
      const faces = vaultUnlocked
        ? person.faces
        : person.faces?.filter((face) => visibleUrls.has(face.mediaUrl));
      res.json({
        id: person.id,
        ...(route?.slug ? { slug: route.slug } : {}),
        name: person.name,
        faceUrl:
          hidesVaultFiles &&
          personCoverHidden(person.id, new Set(vaultStore.list().map((item) => item.storageName)))
            ? null
            : person.faceUrl,
        // The stored count includes faces from hidden Vault files.
        count: hidesVaultFiles ? faces?.length || 0 : person.count,
        jid: person.jid,
        confidence: person.confidence,
        identityHandle: person.identityHandle,
        sourceHandles: person.sourceHandles,
        favorite: person.favorite,
        vaulted,
        // Only the first page carries faces: the person page reads them once
        // and later pages would resend the same array with every 200 files.
        ...(offset === 0 ? { faces } : {}),
        files,
        tags,
        total,
        offset,
        limit,
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.get('/face-coverage', (req, res) => {
    try {
      const coverage = getFaceCoverage();
      res.json(
        isVaultUnlocked(req)
          ? coverage
          : {
              ...coverage,
              indexed: visibleMediaUrls(req, coverage.indexed || []),
              detected: visibleMediaUrls(req, coverage.detected || []),
            },
      );
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.get('/index-status', (req, res) => {
    res.json(facesStatus());
  });

  router.get('/ocr-status', (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!isVaultUnlocked(req))
      return res.status(403).json({ error: 'Unlock Vault to see OCR status' });
    res.json(getOcrStatus?.() ?? { state: 'disabled' });
  });

  // Recursive on-disk size of mediaDataDir, for the sidebar's storage
  // indicator. Deliberately sums every file (not just MEDIA_EXTS) so it
  // reflects actual disk usage, not just what the media grid shows.
  function dirSizeBytes(dir) {
    let total = 0;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      // ENOENT here means the dir was removed between readdir and this
      // recursive call (a real race, not a permissions problem) — skip
      // that subtree rather than abort the whole sum. Anything else
      // (EACCES, etc.) is a real failure and should surface as the
      // route's documented 500, not silently understate the total.
      if (err.code === 'ENOENT') return total;
      throw err;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        total += dirSizeBytes(full);
      } else if (entry.isFile()) {
        try {
          total += fs.statSync(full).size;
        } catch (err) {
          // Same reasoning as above — a file vanishing mid-walk is an
          // expected race; anything else should propagate.
          if (err.code === 'ENOENT') continue;
          throw err;
        }
      }
    }
    return total;
  }

  router.get('/storage-stats', (req, res) => {
    try {
      fs.accessSync(mediaDataDir, fs.constants.R_OK);
    } catch (err) {
      return res.status(500).json({ error: `Cannot read media directory: ${err.message}` });
    }
    try {
      res.json({ mediaBytes: dirSizeBytes(mediaDataDir) });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Media that looks like one library item, ranked by CLIP similarity to its
  // stored vector. The source must be visible to the caller, and locked
  // vault items never reach the ranker, so neither the matches nor `total`
  // say anything about the Vault while it is locked.
  router.get('/similar', (req, res) => {
    const { url } = req.query;
    if (!url || typeof url !== 'string') {
      return res.status(400).json({ error: 'url must be a single string value' });
    }
    if (typeof clipSimilar !== 'function') {
      return res.status(503).json({ error: 'similar_unavailable' });
    }
    try {
      const files = [];
      listMediaDir(mediaDataDir, mediaDataDir, files);
      const vaultUnlocked = isVaultUnlocked(req);
      const visible = vaultStore.decorate(files).filter((f) => vaultUnlocked || !f.vaultId);
      const source = visible.find((f) => f.url === url);
      if (!source) {
        if (!vaultUnlocked && vaultStore.isVaulted(vaultStore.relFromUrl(url))) {
          return res.status(403).json({ error: 'Vault locked' });
        }
        return res.status(404).json({ error: 'Media not found' });
      }
      const ranked = clipSimilar(
        url,
        visible.filter((f) => f.url !== url),
      );
      if (!ranked.ok) {
        if (ranked.error === 'not_indexed') {
          return res.json({ source, state: 'not_indexed', files: [], total: 0 });
        }
        return res.status(503).json({ error: 'similar_unavailable', detail: ranked.error });
      }
      const matches = ranked.results.map(({ file, score }) => ({ ...file, score }));
      res.json({ source, state: 'ok', files: matches, total: matches.length });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Sound Trails (RC-75): the other library media that uses the same TikTok
  // sound as one item, by the sound id saved with its metadata. As with
  // /similar, the source must be visible and locked vault items are left
  // out before counting.
  router.get('/sound', (req, res) => {
    const { url } = req.query;
    if (!url || typeof url !== 'string') {
      return res.status(400).json({ error: 'url must be a single string value' });
    }
    try {
      const files = [];
      listMediaDir(mediaDataDir, mediaDataDir, files);
      const vaultUnlocked = isVaultUnlocked(req);
      const visible = vaultStore.decorate(files).filter((f) => vaultUnlocked || !f.vaultId);
      const source = visible.find((f) => f.url === url);
      if (!source) {
        if (!vaultUnlocked && vaultStore.isVaulted(vaultStore.relFromUrl(url))) {
          return res.status(403).json({ error: 'Vault locked' });
        }
        return res.status(404).json({ error: 'Media not found' });
      }
      const sound = source.music?.id ? source.music : null;
      const matches = sound ? visible.filter((f) => f.url !== url && f.music?.id === sound.id) : [];
      res.json({ source, sound, files: matches, total: matches.length });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // The files screen labels are worked out from: what the caller may see, so
  // a locked Vault can't show through a label, its count or its covers,
  // narrowed to one side when `vault` asks for it.
  function screenLabelFiles(req, decorated) {
    const { vault } = req.query;
    const unlocked = isVaultUnlocked(req);
    return decorated.filter((file) => {
      if (file.vaultId) return unlocked && vault !== 'unvaulted';
      return vault !== 'vaulted';
    });
  }

  // Lists what's currently in mediaDataDir without triggering an index
  // build — for a UI that wants to show what's there (e.g. right after a
  // download) even before "Scan & index" has run on it.
  router.get('/media-list', async (req, res) => {
    const { collection: collectionId, albumTag } = req.query;
    if (collectionId !== undefined && (typeof collectionId !== 'string' || !collectionId))
      return res.status(400).json({ error: 'collection must be a single nonempty string' });
    if (albumTag !== undefined && (typeof albumTag !== 'string' || !albumTag.trim()))
      return res.status(400).json({ error: 'albumTag must be a single nonempty string' });
    let vaultUnlocked = isVaultUnlocked(req);
    let coverageState;
    const faceState = (url) => (coverageState ??= faceStates())(url);
    let collectionFilters;
    let matchesCollection = () => true;
    let matchesDate;
    // Sizes in bytes, lengths in seconds; dates as Unix seconds of the post date.
    let inSizeRange;
    let inLengthRange;
    let inDateRange;
    try {
      if (collectionId) {
        const collection = getSavedCollections?.().find((item) => item.id === collectionId);
        if (!collection) return res.status(404).json({ error: 'This smart album is unavailable.' });
        collectionFilters = collection.filters || {};
        if (collectionFilters.vault === 'vaulted' && !vaultUnlocked)
          return res.status(403).json({ error: 'vault locked' });
        matchesCollection = collectionPredicate(
          collectionFilters,
          req.query,
          vaultUnlocked,
          faceState,
        );
      }
      matchesDate = datePredicate(req.query.date, req.query.dateOffset, req.query.timeZone);
      inSizeRange = rangePredicate(req.query, 'minSize', 'maxSize');
      inLengthRange = rangePredicate(req.query, 'minDuration', 'maxDuration');
      inDateRange = rangePredicate(req.query, 'from', 'to');
    } catch (err) {
      return res.status(400).json({ error: err.message });
    }
    // scanMediaDir() swallows readdir failures at every level (by
    // design, for recursive subdirs), so a caller can't tell an empty
    // result apart from "couldn't read the directory at all" — check
    // the top-level dir explicitly so a real failure is a real 500.
    try {
      fs.accessSync(mediaDataDir, fs.constants.R_OK);
    } catch (err) {
      return res.status(500).json({ error: `Cannot read media directory: ${err.message}` });
    }
    try {
      const files = [];
      const timing = process.env.ROLLCALL_TIMING === '1' ? {} : null;
      const scanStarted = timing ? performance.now() : 0;
      if (timing) listMediaDir(mediaDataDir, mediaDataDir, files, timing);
      else listMediaDir(mediaDataDir, mediaDataDir, files);
      const filterStarted = timing ? performance.now() : 0;
      const decorated = vaultStore.decorate(files);
      // Fix the album membership before applying the view's temporary filters.
      const vaultFiles = decorated.filter(
        (file) =>
          (vaultUnlocked || !file.vaultId) &&
          (!albumTag || hasTag(file.description, albumTag)) &&
          matchesCollection(file) &&
          matchesDate(file.createdAt) &&
          inDateRange(file.createdAt) &&
          inSizeRange(file.size) &&
          inLengthRange(file.duration),
      );
      // req.query.search is an array when the query string repeats the
      // key (?search=a&search=b) — .trim() on that throws, so validate
      // the type first rather than letting it fall through to a 500.
      if (req.query.search !== undefined && typeof req.query.search !== 'string') {
        return res.status(400).json({ error: 'search must be a single string value' });
      }
      const search = (req.query.search || '').trim().toLowerCase();
      const smart = req.query.smart === '1' || req.query.smart === 'true';
      let smartStatus;
      let filtered;
      if (smart) {
        // Ranks by what's in the picture rather than matching text, and
        // keeps that order: the later filters only drop items. Locked
        // vault items never reach the ranker at all.
        if (!search) return res.status(400).json({ error: 'smart search needs search text' });
        if (typeof clipSearch !== 'function') {
          return res.status(503).json({ error: 'smart_search_unavailable' });
        }
        const candidates = vaultFiles;
        // ?scenes=0 leaves the extra pictures out, to compare the two (RC-163).
        const ranked = await clipSearch(search, candidates, { scenes: req.query.scenes !== '0' });
        if (!ranked.ok) {
          return res.status(503).json({ error: 'smart_search_unavailable', detail: ranked.error });
        }
        filtered = ranked.results.map(({ file, score, t }) => ({
          ...file,
          score,
          ...(t === undefined ? {} : { sceneMatch: { t } }),
        }));
      } else {
        // Matches filename plus whatever TikTok metadata the file carries
        // (author name/handle, caption) — a raw filename is usually just an
        // opaque TikTok id, so filename-only search rarely found anything —
        // and any on-screen text OCR read from the picture.
        filtered = search
          ? vaultFiles.filter((file) => matchesMediaSearch(file, search, ocrText))
          : vaultFiles;
      }
      if (req.query.tag !== undefined) {
        if (typeof req.query.tag !== 'string') {
          return res.status(400).json({ error: 'tag must be a single string value' });
        }
        const tag = req.query.tag;
        filtered = filtered.filter((f) => hasTag(f.description, tag));
      }
      if (req.query.label !== undefined) {
        if (typeof req.query.label !== 'string') {
          return res.status(400).json({ error: 'label must be a single string value' });
        }
        // Looked up in the files /screen-labels counted, not the ones left
        // by the filters above, so a label means the same files in both.
        const labelled =
          typeof ocrText === 'function'
            ? filesWithScreenLabel(screenLabelFiles(req, decorated), ocrText, req.query.label)
            : new Set();
        filtered = filtered.filter((f) => labelled.has(f.url));
      }
      // Same three buckets the client used to render as a per-card badge
      // (see app.js's old renderMediaCard) — "faces" (a face was actually
      // detected), "no-faces" (scanned, none found), "unscanned" (not in
      // the index at all yet). Filtered server-side, same as search/tag
      // above, since the grid is paginated — a client-only filter would
      // only ever cover whatever page happened to already be loaded.
      if (req.query.coverage !== undefined) {
        if (typeof req.query.coverage !== 'string') {
          return res.status(400).json({ error: 'coverage must be a single string value' });
        }
        const validCoverage = new Set(['faces', 'no-faces', 'unscanned']);
        if (!validCoverage.has(req.query.coverage)) {
          return res.status(400).json({
            error: 'coverage must be one of: faces, no-faces, unscanned',
          });
        }
        filtered = filtered.filter((file) => faceState(file.url) === req.query.coverage);
      }
      // The Vault session may have expired while a visual search was running.
      vaultUnlocked = vaultUnlocked && isVaultUnlocked(req);
      if (!vaultUnlocked) {
        if (collectionFilters?.vault === 'vaulted')
          return res.status(403).json({ error: 'vault locked' });
        filtered = filtered.filter((file) => !file.vaultId);
      }
      if (smart && typeof clipStatus === 'function')
        smartStatus = clipStatus(
          vaultUnlocked ? vaultFiles : vaultFiles.filter((file) => !file.vaultId),
        );
      // Runs after locked Vault files are gone, so `outdoors` only counts files
      // the caller may see. `considered` keeps the files this filter drops, and
      // the filters below narrow both, so the count is about the files that
      // were asked for.
      let considered;
      const narrow = (keep) => {
        filtered = filtered.filter(keep);
        considered = considered?.filter(keep);
      };
      // Resolve gallery filters before counts and paging.
      const gallery = req.query.gallery === '1';
      const albumVault = collectionFilters?.vault || req.query.vault;
      const unlockedAlbum = vaultUnlocked && req.query.albumBrowse === '1' && !albumVault;
      const showVaultPeople = unlockedAlbum || (vaultUnlocked && albumVault === 'vaulted');
      const people = !gallery
        ? []
        : unlockedAlbum
          ? unlockedAlbumPeople()
          : showVaultPeople
            ? getPersons()
            : libraryPeople(req);
      if (gallery && req.query.person) {
        // Favorites links from before it used this list name the account.
        // Given more than once, only files that show all of them are left.
        for (const wanted of [req.query.person].flat()) {
          const person =
            people.find((item) => item.id === wanted) ||
            people.find((item) => item.name === wanted);
          const urls = new Set(person?.mediaUrls);
          narrow((file) => urls.has(file.url));
        }
      }
      // An album can hold Vault files, so this too must come after they are gone.
      if (req.query.album !== undefined) {
        const rels =
          typeof req.query.album === 'string' ? fileAlbums?.files(req.query.album) : null;
        if (!rels) return res.status(404).json({ error: 'This album no longer exists.' });
        narrow((file) => rels.has(vaultStore.relFromUrl(file.url)));
      }
      if (req.query.unwatched !== undefined) {
        if (req.query.unwatched !== '1')
          return res.status(400).json({ error: 'unwatched must be: 1' });
        if (!watchPositions) return res.status(503).json({ error: 'watched_unavailable' });
        const watched = watchPositions.watched();
        narrow((file) => file.type === 'video' && !watched.has(vaultStore.relFromUrl(file.url)));
      }
      let sources;
      if (gallery && req.query.favoritesOnly === 'true') {
        const favorites = new Set(getFavorites());
        narrow((file) => favorites.has(file.url));
        const sourceOf = (file) => mediaMeta.sourceLabel(file.sourceUrl);
        sources = [...new Set(filtered.map(sourceOf))].sort((a, b) => a.localeCompare(b));
        if (req.query.source !== undefined) {
          if (typeof req.query.source !== 'string') {
            return res.status(400).json({ error: 'source must be a single string value' });
          }
          narrow((file) => sourceOf(file) === req.query.source);
        }
      }
      // The date the gallery groups by: recently added files by their arrival.
      const shownAt = req.query.sort === 'added' ? arrivedAt : ({ createdAt }) => createdAt;
      // One day of the gallery, to select it without scrolling through it.
      if (gallery && req.query.day !== undefined) {
        const { day, timeZone } = req.query;
        // Written back the same way, so 2025-03-01 or a 30 February is refused
        // instead of quietly matching nothing.
        const [year, month, date] = String(day).split('-');
        const createdAt = Date.UTC(year, month - 1, date) / 1000;
        if (localDays('UTC')({ createdAt }) !== day || !timeZone) {
          return res.status(400).json({ error: 'day must look like 2025-3-1, with a timeZone' });
        }
        let dayOf;
        try {
          dayOf = localDays(timeZone, shownAt);
        } catch {
          return res.status(400).json({ error: 'Invalid time zone' });
        }
        narrow((file) => dayOf(file) === day);
      }
      if (req.query.place !== undefined) {
        if (req.query.place !== 'outdoors') {
          return res.status(400).json({ error: 'place must be: outdoors' });
        }
        if (typeof clipVectorFor !== 'function') {
          return res.status(503).json({ error: 'outdoors_unavailable' });
        }
        considered = filtered.map((file) => ({
          ...file,
          outdoorScore: outdoorScore(clipVectorFor(file.url)),
        }));
        filtered = considered.filter(
          (f) => f.outdoorScore !== null && f.outdoorScore >= MIN_OUTDOOR_SCORE,
        );
      }
      // A smart search shows only its best matches, cut after every filter so
      // that none of them misses a lower match. The counts say how many each
      // choice would show.
      const maxShown = smart ? MAX_SMART_RESULTS : Infinity;
      const countShown = (list, keep) => Math.min(list.filter(keep).length, maxShown);
      const vaultCounts = {
        vaulted: countShown(filtered, (f) => f.vaultId),
        unvaulted: countShown(filtered, (f) => !f.vaultId),
      };
      if (req.query.vault !== undefined) {
        if (typeof req.query.vault !== 'string') {
          return res.status(400).json({ error: 'vault must be a single string value' });
        }
        if (!['vaulted', 'unvaulted'].includes(req.query.vault)) {
          return res.status(400).json({ error: 'vault must be one of: vaulted, unvaulted' });
        }
        if (req.query.vault === 'vaulted' && !vaultUnlocked) {
          return res.status(403).json({ error: 'vault locked' });
        }
        narrow((f) => (req.query.vault === 'vaulted' ? Boolean(f.vaultId) : !f.vaultId));
      }
      if (req.query.inbox !== undefined) {
        if (!['unreviewed', 'reviewed', 'all'].includes(req.query.inbox)) {
          return res.status(400).json({ error: 'inbox must be one of: unreviewed, reviewed, all' });
        }
        narrow((file) => file.provenance?.arrivedAt > 0);
        if (req.query.inbox !== 'all')
          narrow((file) =>
            req.query.inbox === 'reviewed' ? Boolean(file.inboxReviewedAt) : !file.inboxReviewedAt,
          );
      }
      // With no type picked, both types share the one list that is shown.
      const typed = req.query.type === undefined ? filtered.slice(0, maxShown) : filtered;
      const typeCounts = {
        image: countShown(typed, (f) => f.type === 'image'),
        video: countShown(typed, (f) => f.type === 'video'),
      };
      if (req.query.type !== undefined) {
        if (typeof req.query.type !== 'string') {
          return res.status(400).json({ error: 'type must be a single string value' });
        }
        if (!['image', 'video'].includes(req.query.type)) {
          return res.status(400).json({ error: 'type must be one of: image, video' });
        }
        narrow((f) => f.type === req.query.type);
      }
      if (smart) filtered = filtered.slice(0, maxShown);
      // A smart search is already in similarity order; a sort would undo it.
      if (!smart) {
        filtered = /^(size|duration)-(asc|desc)$/.test(req.query.sort)
          ? sortByNumber(filtered, req.query.sort)
          : sortMediaFiles(filtered, req.query.sort);
      }
      if (!filtered) {
        return res.status(400).json({
          error:
            'sort must be one of: date-desc, date-asc, added, name, person, size-desc, size-asc, duration-desc, duration-asc',
        });
      }
      if (req.query.inbox !== undefined && !smart) {
        filtered.sort(
          (a, b) => b.provenance.arrivedAt - a.provenance.arrivedAt || a.url.localeCompare(b.url),
        );
      }
      const { limit, offset } = parsePageParams(req);
      const responseStarted = timing ? performance.now() : 0;
      // Only the initial date-sorted gallery request needs the full month index
      // and day counts.
      let months;
      let dayCounts;
      if (
        gallery &&
        req.query.timeZone &&
        !smart &&
        !req.query.inbox &&
        (!req.query.sort || req.query.sort === 'added' || req.query.sort.startsWith('date-'))
      ) {
        let dayOf;
        try {
          dayOf = localDays(req.query.timeZone, shownAt);
        } catch {
          return res.status(400).json({ error: 'Invalid time zone' });
        }
        months = [];
        dayCounts = {};
        const seen = new Set();
        filtered.forEach((file, index) => {
          const day = dayOf(file);
          if (!day) return;
          dayCounts[day] = (dayCounts[day] || 0) + 1;
          const month = day.slice(0, day.lastIndexOf('-'));
          if (seen.has(month)) return;
          seen.add(month);
          months.push({ createdAt: shownAt(file), offset: index });
        });
      }
      let pageFiles = filtered.slice(offset, offset + limit);
      if (gallery) {
        const byUrl = new Map(pageFiles.map((file) => [file.url, []]));
        const vaultRels = new Set(vaultStore.list().map((item) => item.storageName));
        for (const person of people) {
          let badge;
          for (const url of person.mediaUrls || []) {
            const badges = byUrl.get(url);
            if (!badges || badges.length >= 3) continue;
            badge ??= {
              id: person.id,
              name: person.name || person.id,
              faceUrl:
                !showVaultPeople &&
                vaultRels.size &&
                personCoverHidden(person.id, vaultRels, person.mediaUrls)
                  ? null
                  : person.faceUrl || null,
            };
            badges.push(badge);
          }
        }
        pageFiles = pageFiles.map((file) => ({ ...file, people: byUrl.get(file.url) }));
        pageFiles = await withRatios(pageFiles);
      }
      // Every vault rule above has already run, so a match only ever
      // describes a file the caller may see.
      if (search && !smart && typeof ocrMatch === 'function') {
        pageFiles = pageFiles.map((file) => {
          const textMatch = ocrMatch(file.url, search);
          return textMatch ? { ...file, textMatch } : file;
        });
      }
      res.json({
        files: pageFiles,
        months,
        dayCounts,
        sources,
        total: filtered.length,
        vaultCounts,
        typeCounts,
        offset,
        limit,
        ...(smartStatus ? { smart: smartStatus } : {}),
        ...(considered
          ? {
              outdoors: {
                total: considered.length,
                embedded: considered.filter((f) => f.outdoorScore !== null).length,
              },
            }
          : {}),
      });
      if (timing) {
        logger.info(
          `media-list timing ${JSON.stringify({
            ...timing,
            scanMs: filterStarted - scanStarted,
            filterMs: responseStarted - filterStarted,
            responseMs: performance.now() - responseStarted,
            files: files.length,
            offset,
          })}`,
        );
      }
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Everything the Slideshow can play, newest first, in one response: it
  // shuffles and filters over the whole library, and paging /media-list for
  // that walked the media directory once per 200 files. Captions are left to
  // /media-details so this stays small.
  router.get('/slideshow', (req, res) => {
    // scanMediaDir() hides a failed top-level read, as in /media-list.
    try {
      fs.accessSync(mediaDataDir, fs.constants.R_OK);
    } catch (err) {
      return res.status(500).json({ error: `Cannot read media directory: ${err.message}` });
    }
    try {
      const files = [];
      listMediaDir(mediaDataDir, mediaDataDir, files);
      const unlocked = isVaultUnlocked(req);
      res.json({
        files: vaultStore
          .decorate(files)
          .filter((file) => unlocked || !file.vaultId)
          .map(({ url, type, author, vaultId }) => ({
            url,
            type,
            person: author?.handle || author?.name || undefined,
            vaulted: vaultId ? true : undefined,
          })),
        vaultLocked: !unlocked,
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Stored metadata (author, caption, stats, date) for a few known files,
  // read without walking the media directory. Files in a locked Vault are
  // left out.
  router.get('/media-details', (req, res) => {
    const urls = [req.query.url ?? []].flat();
    if (
      !urls.length ||
      urls.length > MAX_DETAIL_URLS ||
      urls.some((url) => typeof url !== 'string')
    ) {
      return res.status(400).json({ error: `Supply 1–${MAX_DETAIL_URLS} media URLs` });
    }
    try {
      const allMeta = mediaMeta.getSharedMediaMeta();
      // relFromUrl() is what the Vault check matches by, so a url it can't
      // read (null) must not reach the metadata by another decoding.
      const known = urls.filter((url) => vaultStore.relFromUrl(url) !== null);
      res.json({
        files: visibleMediaUrls(req, known).map((url) => {
          const rel = vaultStore.relFromUrl(url);
          const type = mediaExts.get(path.extname(rel).toLowerCase()) || 'image';
          return mediaMeta.applyMediaMeta({ url, type }, allMeta[rel]);
        }),
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.post('/inbox/review', (req, res) => {
    const urls = req.body?.urls;
    const reviewed = req.body?.reviewed === undefined ? true : req.body.reviewed;
    if (
      !Array.isArray(urls) ||
      !urls.length ||
      urls.length > 500 ||
      urls.some((url) => typeof url !== 'string') ||
      typeof reviewed !== 'boolean'
    ) {
      return res
        .status(400)
        .json({ error: 'Supply 1–500 media URLs and a boolean reviewed value' });
    }
    try {
      fs.accessSync(mediaDataDir, fs.constants.R_OK);
      const files = [];
      listMediaDir(mediaDataDir, mediaDataDir, files);
      const byUrl = new Map(vaultStore.decorate(files).map((file) => [file.url, file]));
      const selected = [...new Set(urls)].map((url) => byUrl.get(url));
      if (selected.some((file) => !file || !(file.provenance?.arrivedAt > 0))) {
        return res
          .status(400)
          .json({ error: 'Every item must exist and have a known arrival date' });
      }
      if (!isVaultUnlocked(req) && selected.some((file) => file.vaultId)) {
        return res.status(403).json({ error: 'vault locked' });
      }
      const rels = selected.map((file) =>
        decodeURIComponent(file.url.slice('/media-files/'.length)),
      );
      mediaMeta.reviewMedia(rels, reviewed);
      onInboxReviewed();
      res.json({ updated: selected.length, reviewed });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Sites, @handles and apps seen on screen in at least a few files, for the
  // Search page's "Seen on screen" section. `vault` narrows it as it does for
  // /media-list, whose `label` filter lists the files behind each count.
  router.get('/screen-labels', (req, res) => {
    const { vault } = req.query;
    if (vault !== undefined && !['vaulted', 'unvaulted'].includes(vault)) {
      return res.status(400).json({ error: 'vault must be one of: vaulted, unvaulted' });
    }
    if (vault === 'vaulted' && !isVaultUnlocked(req)) {
      return res.status(403).json({ error: 'vault locked' });
    }
    if (typeof ocrText !== 'function') return res.json({ labels: [] });
    try {
      fs.accessSync(mediaDataDir, fs.constants.R_OK);
    } catch (err) {
      return res.status(500).json({ error: `Cannot read media directory: ${err.message}` });
    }
    try {
      const files = [];
      listMediaDir(mediaDataDir, mediaDataDir, files);
      const visible = screenLabelFiles(req, vaultStore.decorate(files));
      res.json({ labels: collectScreenLabels(visible, ocrText) });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Cache Library and unlocked Albums separately. The library is still scanned on every request, because
  // a file added or removed outside Rollcall does not change the database.
  const tagCache = new Map();
  const sameLibrary = (a, b) =>
    a.length === b.length &&
    a.every(
      (file, i) =>
        file.url === b[i].url &&
        file.type === b[i].type &&
        file.size === b[i].size &&
        file.description === b[i].description,
    );

  // Library-wide hashtag list (caption text, not a stored tag field —
  // see extractHashtags()), with per-tag file counts. Independent of
  // /media-list's search/tag/pagination params so a "browse by tag" UI
  // always sees every tag, not just ones on the currently filtered page.
  router.get('/tags', async (req, res) => {
    // Same reasoning as /media-list above — scanMediaDir() swallows
    // readdir failures, so an unreadable mediaDataDir would otherwise
    // come back as a silently-empty { tags: [] } instead of a real 500.
    try {
      fs.accessSync(mediaDataDir, fs.constants.R_OK);
    } catch (err) {
      return res.status(500).json({ error: `Cannot read media directory: ${err.message}` });
    }
    try {
      const files = [];
      listMediaDir(mediaDataDir, mediaDataDir, files);
      // The Library also uses this endpoint and always excludes Vault files.
      const includeVault = req.query.albumBrowse === '1' && isVaultUnlocked(req);
      const library = vaultStore.decorate(files).filter((file) => includeVault || !file.vaultId);
      const lastTags = tagCache.get(includeVault);
      const token = sqliteStore.changeToken();
      if (lastTags?.token === token && sameLibrary(lastTags.library, library))
        return res.json({ tags: lastTags.tags });
      const faceMap = typeof getAlbumFaces === 'function' ? getAlbumFaces() : {};
      const selections = new Map();
      const vaultSelections = new Map();
      for (const { tag } of collectTagCounts(library)) {
        selections.set(tag, sqliteStore.get('album-covers', tag));
        if (includeVault) vaultSelections.set(tag, sqliteStore.get('vault-album-covers', tag));
      }
      const { usable, sizes, frames } = await albumFaceMetadata(mediaDataDir, library, faceMap, [
        ...selections.values(),
        ...vaultSelections.values(),
      ]);
      // Metadata reads are asynchronous; re-check the Vault after they finish.
      const stillUnlocked = includeVault && isVaultUnlocked(req);
      const visibleLibrary = vaultStore
        .decorate(library)
        .filter((file) => stillUnlocked || !file.vaultId);
      const tags = collectTagCounts(visibleLibrary, { covers: true, faceMap: usable });
      const byUrl = new Map(visibleLibrary.map((file) => [file.url, file]));
      for (const item of tags) {
        const file = [stillUnlocked && vaultSelections.get(item.tag), selections.get(item.tag)]
          .map((url) => byUrl.get(url))
          .find((candidate) => candidate && hasTag(candidate.description, item.tag));
        if (file) {
          item.coverUrl = file.url;
          item.coverFaces = usable[file.url] || [];
        }
        if (sizes[item.coverUrl]) item.coverSize = sizes[item.coverUrl];
        if (frames[item.coverUrl] !== undefined) item.coverFrame = frames[item.coverUrl];
      }
      if (stillUnlocked === includeVault && sqliteStore.changeToken() === token)
        tagCache.set(includeVault, { token, library, tags });
      res.json({ tags });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.put('/tags/cover', (req, res) => {
    const { tag, url } = req.body || {};
    if (
      typeof tag !== 'string' ||
      !tag.startsWith('#') ||
      (url !== null && typeof url !== 'string')
    )
      return res.status(400).json({ error: 'Invalid tag or cover' });
    try {
      const includeVault = req.query.albumBrowse === '1' && isVaultUnlocked(req);
      let vaultCover = false;
      if (url !== null) {
        const files = [];
        listMediaDir(mediaDataDir, mediaDataDir, files);
        const file = vaultStore.decorate(files).find((item) => item.url === url);
        if (!file || (!includeVault && file.vaultId) || !hasTag(file.description, tag))
          return res.status(400).json({ error: 'Cover must be a library item in this album' });
        vaultCover = Boolean(file.vaultId);
      }
      // A private cover overrides the public choice only while unlocked.
      sqliteStore.transaction(() => {
        if (!vaultCover) sqliteStore.set('album-covers', url, tag);
        if (includeVault) sqliteStore.set('vault-album-covers', vaultCover ? url : null, tag);
      });
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Both delete routes refuse Vault media while the Vault is locked. Decorating
  // the urls checks every active member record for a path, so it also covers
  // older Vault data where two active records share one path.
  function deleteBlockedByVault(req, urls) {
    return (
      !isVaultUnlocked(req) &&
      vaultStore.decorate(urls.map((url) => ({ url }))).some((file) => file.vaultId)
    );
  }

  const { prepareVaultDeletes, settleVaultDeletes, deleteFiles } = createMediaDeletion(
    mediaDataDir,
    deleteMediaFiles,
  );

  // Body-carried url (not a path param) — a media path can contain slashes
  // (subdirectories), which a single :param segment can't hold.
  router.delete('/media', (req, res) => {
    const { url } = req.body || {};
    if (!url || typeof url !== 'string') {
      return res.status(400).json({ error: 'url required' });
    }
    if (deleteBlockedByVault(req, [url])) {
      return res.status(403).json({ error: 'Vault locked' });
    }
    let prepared;
    try {
      prepared = prepareVaultDeletes([url]);
    } catch (err) {
      return res.status(409).json({ error: err.message });
    }
    const result = deleteMediaFile(url);
    if (!result.ok) {
      settleVaultDeletes(prepared);
      return res.status(result.status || 400).json({ error: result.error });
    }
    // A successful single delete completes its Vault delete whether or not
    // the host reports the deleted rel.
    settleVaultDeletes(prepared, () => true);
    cleanupDeletedMediaMeta([decodedRel(result.rel)]);
    // How many went to the Vault trash instead of being gone for good.
    res.json({ success: true, ...(prepared.length && { trashed: prepared.length }) });
  });

  // Batch delete: body must contain { urls: [...] } — an array of
  // /media-files/<rel> URLs. Each URL is processed independently
  // (deleteMediaFile is idempotent per-URL), so one invalid URL
  // does not abort the batch. Only mounted when deleteMediaFiles
  // is supplied by the host app.
  if (typeof deleteMediaFiles === 'function') {
    router.delete('/batch', (req, res) => {
      const { urls } = req.body || {};
      if (!Array.isArray(urls) || !urls.length) {
        return res.status(400).json({ error: 'urls array required' });
      }
      if (deleteBlockedByVault(req, urls)) return res.status(403).json({ error: 'Vault locked' });
      let prepared;
      try {
        prepared = prepareVaultDeletes(urls);
      } catch (err) {
        return res.status(409).json({ error: err.message });
      }
      const result = deleteFiles(urls, prepared);
      if (!result.ok) return res.status(result.status || 400).json(result);
      res.json(result);
    });
  } else {
    router.delete('/batch', (req, res) => {
      res.status(501).json({ error: 'batch delete not supported' });
    });
  }

  // Perceptual-duplicate scan (dedupScanner.js): hashes every file in
  // mediaDataDir (cached by mtime, so a repeat click only rehashes what
  // changed) and groups visually-near-identical files — TikTok reposts get
  // re-encoded, so a byte/size match would miss almost all of them. Runs
  // as a background job so large libraries do not hold one HTTP request
  // open through video-frame decoding. GET /duplicates/status reports live
  // progress and restores the last completed result after a process restart.
  //
  // One scan at a time: scanWithReport() does a full load-cache/hash/
  // save-cache cycle, so two concurrent runs would each load the same
  // starting cache and the second one to save would clobber the first
  // one's freshly computed hashes (and could prune entries the other just
  // added). A double click, or a slow scan on a large library, is exactly
  // how that'd happen — refuse the second request instead of racing.
  let dupeScanState = { state: 'idle' };

  function listDuplicateScanFiles() {
    fs.accessSync(mediaDataDir, fs.constants.R_OK);
    const files = [];
    scanMediaDir(mediaDataDir, mediaDataDir, files);
    return files;
  }

  router.get('/duplicates/status', (req, res) => {
    if (!isVaultUnlocked(req) && vaultStore.list().length) {
      return res.status(403).json({ error: 'Unlock Vault before inspecting the whole library.' });
    }
    if (dupeScanState.state === 'running' || dupeScanState.state === 'failed') {
      return res.json(dupeScanState);
    }
    try {
      const files = listDuplicateScanFiles();
      const saved = dedupScanner.loadScanReport(mediaDataDir, files);
      if (!saved) return res.json({ state: 'idle' });
      return res.json({ state: 'complete', ...saved });
    } catch (err) {
      return res.status(500).json({ error: `Cannot read media directory: ${err.message}` });
    }
  });

  router.post('/duplicates/scan', (req, res) => {
    if (!isVaultUnlocked(req) && vaultStore.list().length) {
      return res.status(403).json({ error: 'Unlock Vault before inspecting the whole library.' });
    }
    if (dupeScanState.state === 'running') {
      return res.status(409).json({ error: 'duplicate scan already running' });
    }
    let files;
    try {
      files = listDuplicateScanFiles();
    } catch (err) {
      return res.status(500).json({ error: `Cannot read media directory: ${err.message}` });
    }
    dedupScanner.clearScanReport();
    dupeScanState = {
      state: 'running',
      processed: 0,
      total: files.length,
      hashed: 0,
      skipped: 0,
      cached: 0,
      newlyHashed: 0,
      failed: 0,
    };

    // Yield until after the 202 response so even a tiny library follows the
    // same observable start -> progress -> complete lifecycle as a large one.
    Promise.resolve()
      .then(
        trackJob(async () =>
          dedupScanner.scanWithReport(mediaDataDir, files, undefined, {
            onProgress(progress) {
              dupeScanState = { state: 'running', ...progress };
            },
          }),
        ),
      )
      .then((report) => {
        dedupScanner.saveScanReport(report);
        dupeScanState = { state: 'idle' };
      })
      .catch((err) => {
        logger.error(`[rollcallRoutes] duplicate scan failed: ${err.message}`);
        dupeScanState = { state: 'failed', error: err.message };
      });

    return res.status(202).json(dupeScanState);
  });

  router.post('/index-faces', (req, res) => {
    const files = [];
    scanMediaDir(mediaDataDir, mediaDataDir, files);
    scanAsked = true;
    enqueueScan(files);
    res.json({ started: true, total: files.length });
  });

  function hashFile(filePath) {
    return new Promise((resolve, reject) => {
      const hash = crypto.createHash('sha256');
      const stream = fs.createReadStream(filePath);
      stream.on('data', (chunk) => hash.update(chunk));
      stream.on('error', reject);
      stream.on('end', () => resolve(hash.digest('hex')));
    });
  }

  // A file on disk with the same contents that findActiveByHash() cannot see: one
  // outside the Vault, or a Vault file added through a person, which has no
  // recorded hash. Only files of the same size are read. A Vault file wins, so
  // an upload the Vault already holds does not move a second copy into it.
  async function findStoredCopy(files, size, sha256) {
    const candidates = files
      .filter((file) => file.size === size)
      .map(({ rel, type }) => ({ rel, type }))
      .sort((a, b) => vaultStore.isVaulted(b.rel) - vaultStore.isVaulted(a.rel));
    for (const candidate of candidates) {
      try {
        if ((await hashFile(path.join(mediaDataDir, candidate.rel))) === sha256) return candidate;
      } catch (err) {
        logger.warn(
          `[rollcallRoutes] could not compare an upload with ${candidate.rel}: ${err.message}`,
        );
      }
    }
    return null;
  }

  function indexedMediaUrls() {
    try {
      return new Set(getFaceCoverage().indexed || []);
    } catch {
      // Adding to the Vault remains safe when coverage is unavailable; those items stay queued.
      return new Set();
    }
  }

  async function validateUploadedMedia(filePath, ext, type) {
    if (type === 'image') {
      await sharp(filePath).metadata();
      return;
    }
    // Uploads can be 1 GiB, so read only the bytes the check needs.
    const file = await fs.promises.open(filePath, 'r');
    let header;
    try {
      const { buffer, bytesRead } = await file.read(Buffer.alloc(4096), 0, 4096, 0);
      header = buffer.subarray(0, bytesRead);
    } finally {
      await file.close();
    }
    const isIsoBaseMedia = ['.mp4', '.mov'].includes(ext) && header.includes(Buffer.from('ftyp'));
    const isMatroska =
      ['.webm', '.mkv'].includes(ext) &&
      header.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]));
    if (!isIsoBaseMedia && !isMatroska)
      throw new Error('file contents do not match a supported video format');
  }

  // An uploading app (Hentai-Park's vault send) may name the account the media
  // came from. The handle is stored in the same `@handle` shape as a TikTok
  // author, with no source prefix, so a file joins that handle's person, and
  // an account with the same name on another site deliberately shares it.
  function uploadSource(fields) {
    const single = (name) => {
      const value = fields?.[name];
      if (value === undefined) return undefined;
      const values = Array.isArray(value) ? value : [value];
      if (values.length !== 1 || typeof values[0] !== 'string')
        throw new Error(`${name} must be given once`);
      return values[0].trim() || undefined;
    };
    const rawHandle = single('handle');
    const rawUrl = single('sourceUrl');
    let handle = null;
    if (rawHandle !== undefined) {
      const key = vaultStore.handleKey(rawHandle);
      if (!/^[\p{L}\p{N}._-]{1,64}$/u.test(key)) throw new Error('invalid handle');
      handle = `@${key}`;
    }
    let sourceUrl = null;
    if (rawUrl !== undefined) {
      let parsed;
      try {
        parsed = new URL(rawUrl);
      } catch {
        throw new Error('invalid sourceUrl');
      }
      if (
        rawUrl.length > 2048 ||
        !['http:', 'https:'].includes(parsed.protocol) ||
        parsed.username ||
        parsed.password
      )
        throw new Error('invalid sourceUrl');
      sourceUrl = parsed.href;
    }
    return { handle, sourceUrl };
  }

  router.post('/upload', (req, res) => {
    const uploadTempDir = fs.mkdtempSync(path.join(mediaDataDir, '.rollcall-upload-'));
    let uploadFileCount = 0;
    let tooManyFiles = false;
    const form = formidable.formidable({
      multiples: true,
      uploadDir: uploadTempDir,
      keepExtensions: true,
      allowEmptyFiles: false,
      maxFiles: 50,
      maxFileSize: 1024 * 1024 * 1024,
      // Unset, Formidable reuses maxFileSize here, so all files would share
      // 1 GiB. Bounded because uploads are written to the media disk first.
      maxTotalFileSize: 10 * 1024 * 1024 * 1024,
      filter: ({ name }) => {
        if (name !== 'files') return false;
        uploadFileCount += 1;
        if (uploadFileCount > 50) {
          tooManyFiles = true;
          return false;
        }
        return true;
      },
    });

    form.parse(req, (error, fields, parsedFiles) => {
      const parsed = parsedFiles || {};
      const files = Array.isArray(parsed.files) ? parsed.files : parsed.files ? [parsed.files] : [];

      // On a refusal Formidable deletes its own files a moment after this
      // callback starts. When that collides with this, Bun's rm can report
      // success and leave the folder, so look, and try again if it is there.
      const removeTempFiles = async () => {
        for (let attempt = 1; ; attempt += 1) {
          await fs.promises.rm(uploadTempDir, {
            recursive: true,
            force: true,
            maxRetries: 10,
            retryDelay: 50,
          });
          if (!fs.existsSync(uploadTempDir)) return;
          if (attempt === 10) throw new Error(`${path.basename(uploadTempDir)} is still there`);
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
      };

      if (error) {
        const status = error.code === 1009 || error.code === 1016 ? 413 : 400;
        void removeTempFiles()
          .then(() => res.status(status).json({ error: error.message }))
          .catch((cleanupError) => {
            logger.error(`[rollcallRoutes] upload temp cleanup failed: ${cleanupError.message}`);
            if (!res.headersSent)
              res.status(500).json({ error: 'upload temporary files could not be removed' });
          });
        return;
      }
      if (tooManyFiles) {
        void removeTempFiles()
          .then(() => res.status(400).json({ error: 'options.maxFiles (50) exceeded' }))
          .catch((cleanupError) => {
            logger.error(`[rollcallRoutes] upload temp cleanup failed: ${cleanupError.message}`);
            if (!res.headersSent)
              res.status(500).json({ error: 'upload temporary files could not be removed' });
          });
        return;
      }
      if (!files.length) {
        void removeTempFiles()
          .then(() => res.status(400).json({ error: 'no media files supplied' }))
          .catch((cleanupError) => {
            logger.error(`[rollcallRoutes] upload temp cleanup failed: ${cleanupError.message}`);
            if (!res.headersSent)
              res.status(500).json({ error: 'upload temporary files could not be removed' });
          });
        return;
      }
      let source;
      try {
        source = uploadSource(fields);
      } catch (sourceError) {
        void removeTempFiles()
          .then(() => res.status(400).json({ error: sourceError.message }))
          .catch((cleanupError) => {
            logger.error(`[rollcallRoutes] upload temp cleanup failed: ${cleanupError.message}`);
            if (!res.headersSent)
              res.status(500).json({ error: 'upload temporary files could not be removed' });
          });
        return;
      }

      void trackJob(async () => {
        const uploaded = [];
        const importJobId = crypto.randomUUID();
        // Library files to move into the Vault once every upload is accepted, so
        // a refused upload leaves the Library as it was.
        const storedCopies = [];
        let storedFiles = null;
        try {
          for (const file of files) {
            const originalName = path.basename(file.originalFilename || 'upload');
            const ext = path.extname(originalName).toLowerCase();
            const type = mediaExts.get(ext);
            if (!type) throw new Error(`unsupported media type: ${originalName}`);
            await validateUploadedMedia(file.filepath, ext, type);
            const sha256 = await hashFile(file.filepath);
            const duplicate = vaultStore.findActiveByHash(sha256);
            if (duplicate) {
              fs.rmSync(file.filepath, { force: true });
              uploaded.push({
                id: duplicate.id,
                url: vaultStore.urlFromRel(duplicate.storageName),
                type: duplicate.type,
                duplicate: true,
                indexStatus: duplicate.indexStatus,
              });
              continue;
            }
            storedFiles ??= await findMediaFiles(mediaDataDir);
            const stored = await findStoredCopy(storedFiles, file.size, sha256);
            if (stored) {
              const result = { duplicate: true };
              uploaded.push(result);
              storedCopies.push({ ...stored, size: file.size, sha256, result });
              continue;
            }

            const stem =
              path
                .basename(originalName, ext)
                .replace(/[^\p{L}\p{N}._-]+/gu, '_')
                .replace(/^\.+/, '_') || 'upload';
            const filename = `${stem}-${crypto.randomUUID()}${ext}`;
            const destination = path.join(mediaDataDir, filename);
            fs.renameSync(file.filepath, destination);
            const item = vaultStore.createItem({
              storageName: filename,
              originalName,
              type,
              size: fs.statSync(destination).size,
              sha256,
            });
            // Vault uploads have no TikTok post date — stamp upload time as
            // createdAt so the media grid's date-header grouping (which skips
            // grouping entirely for a missing createdAt) has something to key
            // off of, same as every TikTok-downloaded file already does.
            mediaMeta.recordImport(
              filename,
              {
                method: 'upload',
                arrivedAt: item.uploadedAt,
                importJobId,
                originalName,
                sourceAccount: source.handle,
                sourceUrl: source.sourceUrl,
              },
              {
                createdAt: item.uploadedAt,
                ...(source.handle ? { authorHandle: source.handle } : {}),
              },
            );
            if (source.handle)
              vaultStore.captureAuthoredMedia(
                { storageName: filename, type, size: item.size },
                source.handle,
              );
            uploaded.push({
              id: item.id,
              vaultId: item.id,
              url: `/media-files/${encodeURIComponent(filename)}`,
              type,
              indexStatus: item.indexStatus,
            });
          }
          if (storedCopies.some(({ rel }) => !fs.existsSync(path.join(mediaDataDir, rel))))
            throw new Error('a matching file was removed during the upload; try again');
          const indexedUrls = storedCopies.length ? indexedMediaUrls() : null;
          let moved = false;
          for (const { rel, type, size, sha256, result } of storedCopies) {
            const url = vaultStore.urlFromRel(rel);
            let item = vaultStore.isVaulted(rel) ? vaultStore.findByRel(rel) : null;
            if (!item) {
              item = vaultStore.createItem({
                storageName: rel,
                originalName: path.basename(rel),
                type,
                size,
                sha256,
                indexStatus: indexedUrls.has(url) ? 'indexed' : 'queued',
              });
              moved = true;
              result.movedFromLibrary = true;
            }
            Object.assign(result, { id: item.id, url, type, indexStatus: item.indexStatus });
          }
          if (moved) onInboxReviewed();
        } catch (uploadError) {
          for (const item of uploaded) {
            if (!item.duplicate) {
              vaultStore.removeItem(item.id);
              mediaMeta.deleteMediaMeta(decodeURIComponent(item.url.split('/').pop()));
              fs.rmSync(path.join(mediaDataDir, decodeURIComponent(item.url.split('/').pop())), {
                force: true,
              });
            }
          }
          await removeTempFiles();
          return res.status(400).json({ error: uploadError.message });
        }

        // The flat sourceHandle is what the indexer reads for a fresh file, as
        // tiktokDownload's onDownloaded hook passes it.
        const filesToIndex = uploaded
          .filter((file) => file.vaultId)
          .map((file) => (source.handle ? { ...file, sourceHandle: source.handle } : file));
        await removeTempFiles();
        enqueueScan(filesToIndex);
        return res.status(201).json({ uploaded, total: uploaded.length });
      })().catch((uploadError) => {
        void removeTempFiles().catch((cleanupError) => {
          logger.error(`[rollcallRoutes] upload temp cleanup failed: ${cleanupError.message}`);
        });
        if (!res.headersSent)
          res.status(500).json({ error: `upload failed: ${uploadError.message}` });
      });
    });
  });

  router.get('/vault/persons', (req, res) => {
    if (!isVaultUnlocked(req)) return res.status(403).json({ error: 'Vault locked' });
    const current = new Map(getPersons().map((person) => [person.id, person]));
    res.json({
      persons: vaultStore.listPeople().map((person) => {
        const { name, slug } = current.get(person.id) ?? {};
        return { ...person, name: name ?? person.name, ...(slug ? { slug } : {}) };
      }),
    });
  });

  router.put('/vault/persons/:id', (req, res) => {
    if (!isVaultUnlocked(req)) return res.status(403).json({ error: 'Unlock the Vault first' });
    const { id } = req.params;
    const vaulted = req.body?.vaulted;
    if (typeof vaulted !== 'boolean') {
      return res.status(400).json({ error: 'vaulted must be a boolean' });
    }
    if (!vaulted) {
      vaultStore.setPersonMembership(id, null, [], false);
      onInboxReviewed();
      return res.json({ vaulted });
    }

    try {
      const person = getPersonWithFaces(id);
      if (!person) return res.status(404).json({ error: 'Person not found' });
      fs.accessSync(mediaDataDir, fs.constants.R_OK);
      const files = [];
      scanMediaDir(mediaDataDir, mediaDataDir, files);
      const personPaths = new Set((person.mediaUrls || []).map(vaultStore.relFromUrl));
      const handles = new Set(
        [person.identityHandle, ...(person.sourceHandles || [])]
          .map(vaultStore.handleKey)
          .filter(Boolean),
      );
      const indexed = new Set((getFaceCoverage().indexed || []).map(vaultStore.relFromUrl));
      const matched = files.flatMap((file) => {
        const rel = vaultStore.relFromUrl(file.url);
        const handle = vaultStore.handleKey(file.author?.handle);
        if (!rel || (!personPaths.has(rel) && !handles.has(handle))) return [];
        // A file deleted after the scan has nothing left to protect.
        const stat = fs.statSync(path.join(mediaDataDir, rel), { throwIfNoEntry: false });
        if (!stat?.isFile()) return [];
        return [
          {
            storageName: rel,
            originalName: path.basename(rel),
            type: file.type,
            size: stat.size,
            indexStatus: indexed.has(rel) ? 'indexed' : 'queued',
          },
        ];
      });
      vaultStore.setPersonMembership(id, person.name, matched, true, [...handles]);
      onInboxReviewed();
      res.json({ vaulted, total: matched.length });
    } catch (err) {
      logger.warn(`[rollcallRoutes] vault person ${id} failed: ${err.message}`);
      res.status(500).json({ error: err.message });
    }
  });

  router.post('/vault/release', (req, res) => {
    if (!isVaultUnlocked(req)) return res.status(403).json({ error: 'Unlock the Vault first' });
    const urls = req.body?.urls;
    if (!Array.isArray(urls) || !urls.length || urls.length > 200) {
      return res.status(400).json({ error: 'Select between 1 and 200 files' });
    }
    const rels = urls.map(vaultStore.relFromUrl);
    if (rels.some((rel) => !rel)) return res.status(400).json({ error: 'Invalid media URL' });
    const total = vaultStore.releaseFiles(rels);
    if (total) onInboxReviewed();
    res.json({ total });
  });

  router.post('/vault/adopt', async (req, res) => {
    if (!isVaultUnlocked(req)) return res.status(403).json({ error: 'Unlock the Vault first' });
    const urls = req.body?.urls;
    if (!Array.isArray(urls) || !urls.length) {
      return res.status(400).json({ error: 'urls must be a non-empty array' });
    }
    if (urls.length > 200) {
      return res.status(400).json({ error: 'a maximum of 200 files can be adopted at once' });
    }

    const indexedUrls = indexedMediaUrls();
    const adopted = [];
    const duplicates = [];
    const skipped = [];
    for (const url of urls) {
      const rel = vaultStore.relFromUrl(url);
      if (!rel) {
        skipped.push({ url, reason: 'invalid media URL' });
        continue;
      }
      const existing = vaultStore.findByRel(rel);
      if (vaultStore.isVaulted(rel)) {
        skipped.push({ url, reason: 'already vaulted', id: existing.id });
        continue;
      }
      const ext = path.extname(rel).toLowerCase();
      const type = mediaExts.get(ext);
      if (!type) {
        skipped.push({ url, reason: 'unsupported media type' });
        continue;
      }
      const source = path.resolve(mediaDataDir, rel);
      const root = path.resolve(mediaDataDir) + path.sep;
      if (!source.startsWith(root) || !fs.existsSync(source)) {
        skipped.push({ url, reason: 'file is missing' });
        continue;
      }
      const sha256 = await hashFile(source);
      if (vaultStore.isVaulted(rel)) {
        skipped.push({ url, reason: 'already vaulted' });
        continue;
      }
      const duplicate = vaultStore.findActiveByHash(sha256);
      if (duplicate) {
        duplicates.push({ url, id: duplicate.id });
        continue;
      }
      const item = vaultStore.createItem({
        storageName: rel,
        originalName: path.basename(rel),
        type,
        size: fs.statSync(source).size,
        sha256,
        indexStatus: indexedUrls.has(url) ? 'indexed' : 'queued',
      });
      adopted.push({ id: item.id, url, type, indexStatus: item.indexStatus });
    }
    if (adopted.length) onInboxReviewed();
    res.status(201).json({ adopted, duplicates, skipped, total: adopted.length });
  });

  router.get('/vault/items', (req, res) => {
    if (!isVaultUnlocked(req)) return res.status(403).json({ error: 'vault locked' });
    const deleted = req.query.deleted === 'true';
    if (
      req.query.deleted !== undefined &&
      req.query.deleted !== 'true' &&
      req.query.deleted !== 'false'
    ) {
      return res.status(400).json({ error: 'deleted must be true or false' });
    }
    res.json({ items: vaultStore.list({ deleted }).map(vaultStore.publicItem) });
  });

  const restoredFile = (item) => ({
    vaultId: item.id,
    url: vaultStore.urlFromRel(item.storageName),
    type: mediaExts.get(path.extname(item.storageName).toLowerCase()),
  });

  // The trash page. All of it answers "Vault locked" and nothing else while
  // the Vault is locked, so not even a count shows.
  const requireUnlocked = (req, res, next) =>
    isVaultUnlocked(req) ? next() : res.status(403).json({ error: 'Vault locked' });
  const NOT_IN_TRASH = 'it is no longer in the trash';
  const requestedIds = (req, res) => {
    const ids = req.body?.ids;
    if (Array.isArray(ids) && ids.length && ids.every((id) => id && typeof id === 'string'))
      return [...new Set(ids)];
    res.status(400).json({ error: 'ids must be a list of trash item ids' });
    return null;
  };

  router.get('/vault/trash', requireUnlocked, (req, res) => {
    const { items, ...summary } = vaultStore.listTrash();
    res.json(req.query.summary === 'true' ? summary : { items, ...summary });
  });

  router.get('/vault/trash/:id/thumb', requireUnlocked, async (req, res) => {
    const file = await vaultStore.trashThumb(req.params.id);
    if (!file || !isVaultUnlocked(req)) return res.status(404).json({ error: 'no picture' });
    // Not kept by the browser, where it would outlive locking the Vault.
    res.set('Cache-Control', 'private, no-store');
    res.set('Content-Type', 'image/jpeg').send(fs.readFileSync(file));
  });

  // Hentai-Park tells here which of its uploads it sent to Telegram as well. Like
  // an upload it works while the Vault is locked, and it never says what is there.
  router.post('/vault/telegram-copies', (req, res) => {
    const uploads = req.body?.uploads;
    if (
      !Array.isArray(uploads) ||
      !uploads.length ||
      uploads.length > 200 ||
      !uploads.every((id) => typeof id === 'string' && /^[0-9a-f]{10}$/.test(id))
    )
      return res.status(400).json({ error: 'uploads must be 1 to 200 upload ids' });
    noteTelegramCopies(uploads);
    res.json({ ok: true });
  });

  router.post('/vault/trash/restore', requireUnlocked, async (req, res) => {
    const ids = requestedIds(req, res);
    if (!ids) return;
    const restored = [];
    const failed = [];
    for (const id of ids) {
      try {
        const item = vaultStore.restore(mediaDataDir, id);
        if (item) restored.push(item);
        else failed.push({ id, error: NOT_IN_TRASH });
      } catch (err) {
        failed.push({ id, error: err.message });
      }
      // Copying many large files would hold up every other request.
      await new Promise((resolve) => setImmediate(resolve));
    }
    if (restored.length) enqueueScan(restored.map(restoredFile));
    res.json({ done: restored.map(({ id }) => id), failed });
  });

  router.post('/vault/trash/delete', requireUnlocked, (req, res) => {
    const ids = requestedIds(req, res);
    if (!ids) return;
    try {
      const { done, failed } = vaultStore.deleteFromTrash(ids);
      const codes = new Map(failed.map(({ id, code }) => [id, code]));
      res.json({
        done,
        failed: ids
          .filter((id) => !done.includes(id))
          .map((id) => ({
            id,
            error: codes.has(id) ? `it could not be deleted (${codes.get(id)})` : NOT_IN_TRASH,
          })),
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.post('/vault/items/:id/restore', (req, res) => {
    if (!isVaultUnlocked(req)) return res.status(403).json({ error: 'vault locked' });
    try {
      const item = vaultStore.restore(mediaDataDir, req.params.id);
      if (!item) return res.status(404).json({ error: 'vault item not found' });
      enqueueScan([restoredFile(item)]);
      res.json({ item: vaultStore.publicItem(item), indexing: true });
    } catch (err) {
      res.status(409).json({ error: err.message });
    }
  });

  if (typeof createPerson === 'function') {
    // The Vault file a request names, or null once it has been answered.
    const requestedFile = (req, res, vaultOnly = true) => {
      const refuse = (status, error) => {
        res.status(status).json({ error });
        return null;
      };
      if (!isVaultUnlocked(req)) return refuse(403, 'Unlock the Vault first');
      const url = req.body?.url;
      const rel = vaultStore.relFromUrl(url);
      if (!rel) return refuse(400, 'Invalid media URL');
      if (vaultOnly && !vaultStore.isVaulted(rel))
        return refuse(400, 'Only files in the Vault can be added to a person by hand');
      return url;
    };

    router.post('/persons', (req, res) => {
      const url = requestedFile(req, res);
      if (!url) return;
      const name = typeof req.body.name === 'string' ? req.body.name.trim() : '';
      if (!name) return res.status(400).json({ error: 'name required' });
      const result = createPerson(name, url);
      if (!result.ok) return res.status(result.status).json({ error: result.error });
      onInboxReviewed();
      res.status(201).json({ person: result.person });
    });

    router.post('/persons/:id/media', (req, res) => {
      const url = requestedFile(req, res);
      if (!url) return;
      const result = linkPersonMedia(req.params.id, url);
      if (!result.ok) return res.status(result.status).json({ error: result.error });
      onInboxReviewed();
      res.json({ success: true });
    });

    router.delete('/persons/:id/media', (req, res) => {
      // The file may have moved to the Library since it was added.
      const url = requestedFile(req, res, false);
      if (!url) return;
      const { id } = req.params;
      if (vaultStore.isPersonVaulted(id)) {
        const person = getPersonWithFaces(id);
        if (person && !person.faces.length && person.mediaUrls.every((item) => item === url))
          return res.status(409).json({
            error: 'This is their only file. Remove this person from the Vault first',
          });
      }
      const result = unlinkPersonMedia(id, url);
      if (!result.ok) return res.status(result.status).json({ error: result.error });
      onInboxReviewed();
      res.json({ success: true, removed: result.removed });
    });
  }

  router.patch('/persons/:id', (req, res) => {
    const { name, mergeInto, jid, favorite } = req.body;
    if (mergeInto) {
      // Someone moved into the Vault gets the 409 below, locked or not.
      const refused = [req.params.id, mergeInto].some(
        (id) => !vaultStore.isPersonVaulted(id) && personLocked(req, id),
      );
      if (refused) return res.status(403).json({ error: 'Vault locked' });
      if (vaultStore.isPersonVaulted(req.params.id) || vaultStore.isPersonVaulted(mergeInto)) {
        return res
          .status(409)
          .json({ error: 'Remove vaulted people from the Vault before merging them' });
      }
      const mergeLog = {
        event: 'person_merge',
        sourceId: req.params.id,
        targetId: mergeInto,
        body: req.body,
      };
      let ok;
      try {
        ok = mergePerson(req.params.id, mergeInto);
      } catch (error) {
        logger.error(JSON.stringify({ ...mergeLog, status: 500, outcome: 'failed' }));
        throw error;
      }
      logger.info(
        JSON.stringify({
          ...mergeLog,
          status: ok ? 200 : 404,
          outcome: ok ? 'merged' : 'not_found',
        }),
      );
      if (!ok) return res.status(404).json({ error: 'Person not found' });
      onInboxReviewed();
      return res.json({ success: true });
    }
    if (personLocked(req, req.params.id)) {
      return res.status(403).json({ error: 'Vault locked' });
    }
    // Toggle-only, same contract as POST /favorites (media) — `favorite`'s
    // own value is ignored, only its presence matters, so the client
    // doesn't need to know the current state to flip it.
    if (favorite !== undefined) {
      if (typeof toggleFavoritePerson !== 'function') {
        return res.status(503).json({ error: 'favorites_disabled' });
      }
      const favorited = toggleFavoritePerson(req.params.id);
      if (favorited === null) return res.status(404).json({ error: 'Person not found' });
      return res.json({ success: true, favorite: favorited });
    }
    if (jid !== undefined) {
      const ok = linkPersonJid(req.params.id, jid || null);
      if (!ok) return res.status(404).json({ error: 'Person not found' });
      return res.json({ success: true });
    }
    if (!name || !name.trim()) return res.status(400).json({ error: 'name required' });
    const ok = renamePerson(req.params.id, name.trim());
    if (!ok) return res.status(404).json({ error: 'Person not found' });
    onInboxReviewed();
    res.json({ success: true });
  });

  router.delete('/persons/:id', (req, res) => {
    if (vaultStore.isPersonVaulted(req.params.id)) {
      return res
        .status(409)
        .json({ error: 'Remove this person from the Vault before deleting them' });
    }
    if (personLocked(req, req.params.id)) return res.status(403).json({ error: 'Vault locked' });
    const ok = deletePerson(req.params.id);
    if (!ok) return res.status(404).json({ error: 'Person not found' });
    onInboxReviewed();
    res.json({ success: true });
  });

  // "This crop is wrong" from a person's face-review grid (the web person page)
  // — durably removes one face detection (see getPersonWithFaces/rejectFace in
  // faceIndexer.js for why this, not a full person-to-person reassignment,
  // is what's safe to ship first). Deleting the last face a person has
  // deletes the person too, mirroring DELETE /persons/:id's own effect —
  // the client's 404 handling for "this person is gone" already covers it.
  router.delete('/faces/:id', (req, res) => {
    if (faceLocked(req, req.params.id)) return res.status(403).json({ error: 'Vault locked' });
    const ok = rejectFace(req.params.id);
    if (!ok) return res.status(404).json({ error: 'Face not found' });
    res.json({ success: true });
  });

  // Move a face onto a different existing person (durable — see
  // reassignFace/pinnedPersonId in faceIndexer.js), or clear a prior
  // reassignment ({ unpin: true }) so the next rescan is free to recluster
  // it normally again. Same body-field-discriminated shape as
  // PATCH /persons/:id above.
  router.patch('/faces/:id', (req, res) => {
    const { personId, unpin, setCover } = req.body || {};
    if (faceLocked(req, req.params.id) || (personId && personLocked(req, personId)))
      return res.status(403).json({ error: 'Vault locked' });
    if (unpin) {
      const ok = unpinFace(req.params.id);
      if (!ok) return res.status(404).json({ error: 'Face not found' });
      return res.json({ success: true });
    }
    if (setCover) {
      const result = setFaceCover(req.params.id);
      if (!result.ok) return res.status(404).json({ error: 'Face not found' });
      return res.json({ success: true, cover: result.cover });
    }
    if (!personId) return res.status(400).json({ error: 'personId required' });
    const ok = reassignFace(req.params.id, personId);
    if (!ok) return res.status(404).json({ error: 'Face or person not found' });
    res.json({ success: true });
  });

  // Favorites — each route only mounts if its callback was supplied.
  if (typeof getFavorites === 'function') {
    router.get('/favorites', (req, res) => {
      try {
        res.json({ favorites: visibleMediaUrls(req, getFavorites()) });
      } catch (err) {
        res.status(500).json({ error: err.message });
      }
    });

    // Decode + applyMediaMeta mirror /persons/:id's file-hydration exactly
    // (see above) — favUrl is the same kind of /media-files/<rel> URL, so a
    // filename with spaces/# ended up unmatched against media-meta's
    // decoded keys, and type was hand-copied from a meta.type field that
    // doesn't exist (see the mediaExts fix below) instead of going through
    // the same helper every other route uses.
    router.get('/favorites/media', (req, res) => {
      try {
        const allMeta = mediaMeta.getAllMediaMeta();
        const favorites = visibleMediaUrls(req, getFavorites());
        const media = favorites.map((favUrl) => ({
          ...mediaFileOf(favUrl, allMeta),
          size: mediaSize(favUrl),
        }));
        res.json({ media });
      } catch (err) {
        res.status(500).json({ error: err.message });
      }
    });
  }

  if (typeof toggleFavorite === 'function') {
    router.post('/favorites', (req, res) => {
      const { url } = req.body || {};
      if (!url || typeof url !== 'string') {
        return res.status(400).json({ error: 'url required' });
      }
      const favorited = toggleFavorite(url);
      // null means the url was rejected (normalizeMediaUrl failed) — a
      // real toggle result is always a boolean, so this can't be confused
      // with a valid "just unfavorited" (false) response.
      if (favorited === null) {
        return res.status(400).json({ error: 'invalid media url' });
      }
      res.json({ favorited });
    });
  }

  return router;
}

module.exports = {
  createFaceRoutes,
};
