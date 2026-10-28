'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const formidable = require('formidable');
const sharp = require('sharp');
const mediaMeta = require('./mediaMeta');
const dedupScanner = require('./dedupScanner');
const thumbnailer = require('./thumbnailer');
const logger = require('./logger');
const vaultStore = require('./vaultStore');
const { resolveMediaPath } = require('./mediaPath');
const vaultVisibility = require('./vaultVisibility');
const { hasTag, collectTagCounts } = require('./hashtags');

function datePredicate(value, offset) {
  if (value === undefined || value === '') return () => true;
  if (typeof value !== 'string' || !['today', 'week', 'month', 'older'].includes(value)) {
    throw new Error('date must be one of: today, week, month, older');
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

function createFaceRoutes({
  onInboxReviewed = () => {},
  mediaDataDir,
  scanMediaDir,
  mediaExts,
  facesDir,
  mediaThumbsDir,
  facesBuildIndex,
  facesStatus,
  getPersons,
  getAllPersonFaceDetails = null,
  getFaceAssetSourceUrl = () => null,
  setPersonQualityReviewed,
  getFaceCoverage,
  reconcileLibrary,
  getOperationHistory,
  getDuplicatePersonSuggestions,
  dismissDuplicatePersonSuggestion,
  renamePerson,
  mergePerson,
  deletePerson,
  getPersonWithFaces,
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
  // A second, independent password gate scoped to vault items only (see
  // server.js/bun-server.js — both derive this from ROLLCALL_SESSION_SECRET
  // with domain separation, never reusing the main session secret directly,
  // so a stolen main-session cookie can't be replayed as a vault-unlock
  // cookie). vaultConfigured=false (the default) means this feature is off
  // and every vault-gated check below is a no-op, matching pre-existing
  // behavior for hosts that never set it up.
  vaultConfigured = false,
  vaultSessionSecret = null,
  routerFactory = () => require('express').Router(),
  staticFactory = (directory, authorize) => {
    const serve = require('express').static(directory);
    return (req, res, next) => {
      const denied = authorize?.(req, req.path);
      if (denied) return res.status(denied.status).json(denied.body);
      return serve(req, res, next);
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

  async function drainScanQueue() {
    scanDraining = true;
    try {
      while (pendingScanFiles.size) {
        const batch = Array.from(pendingScanFiles.values());
        pendingScanFiles = new Map();
        vaultStore.setIndexStatus(batch.map((file) => file.vaultId).filter(Boolean), 'indexing');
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
          await new Promise((resolve) => setTimeout(resolve, 1000));
        } else if (outcome?.ok === false || outcome?.retryable) {
          vaultStore.setIndexStatus(
            batch.map((file) => file.vaultId).filter(Boolean),
            'failed',
            outcome.error || 'indexing failed',
          );
        } else {
          vaultStore.setIndexStatus(batch.map((file) => file.vaultId).filter(Boolean), 'indexed');
        }
      }
    } finally {
      scanDraining = false;
    }
  }

  function enqueueScan(files) {
    for (const file of files) pendingScanFiles.set(file.url, file);
    if (!scanDraining) drainScanQueue();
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

  function personLatestMediaAt(person, allMeta) {
    return Math.max(0, ...(person.mediaUrls || []).map((url) => mediaUpdatedAt(url, allMeta)));
  }

  const router = routerFactory();
  const vaultLookupByRequest = new WeakMap();

  // req.get() is implemented by both the real Express Router and
  // lib/bunRouter.js's nodeRequest shim (unlike req.headers.cookie, which
  // only the former exposes directly) — reading the cookie this way keeps
  // this check working under both without threading a per-server cookie
  // parser through createFaceRoutes' options.
  function isVaultUnlocked(req) {
    return vaultVisibility.isVaultUnlocked(req, {
      configured: vaultConfigured,
      secret: vaultSessionSecret,
    });
  }

  function vaultedMediaUrl(url, req) {
    if (!req || typeof req !== 'object')
      return vaultVisibility.isVaultedMediaUrl(mediaDataDir, url);
    let lookup = vaultLookupByRequest.get(req);
    if (!lookup) {
      lookup = vaultVisibility.createVaultedMediaUrlLookup(mediaDataDir);
      vaultLookupByRequest.set(req, lookup);
    }
    return lookup(url);
  }

  function visiblePersonName(person, req) {
    if (!vaultConfigured || isVaultUnlocked(req)) return { id: person.id, name: person.name };
    const mediaUrls = person.mediaUrls || [];
    let hasVisibleMedia = false;
    let hasHiddenMedia = mediaUrls.length === 0;
    for (const url of mediaUrls) {
      if (vaultedMediaUrl(url, req)) hasHiddenMedia = true;
      else hasVisibleMedia = true;
    }
    if (!hasVisibleMedia && mediaUrls.length) return null;
    const nameHandle = person.name?.startsWith('@') ? person.name.slice(1).toLowerCase() : null;
    const hiddenHandleName =
      hasHiddenMedia &&
      nameHandle &&
      (person.sourceHandles || []).some((handle) => handle.toLowerCase() === nameHandle);
    return {
      id: person.id,
      name: hiddenHandleName && person.nameSource !== 'custom' ? 'Person' : person.name,
    };
  }

  function faceAssetSource(filename) {
    try {
      return getFaceAssetSourceUrl(filename);
    } catch (err) {
      logger.warn(`[rollcallRoutes] face asset lookup failed: ${err.message}`);
      return null;
    }
  }

  function faceAssetVisible(url, req) {
    if (!vaultConfigured || isVaultUnlocked(req)) return true;
    if (typeof url !== 'string' || !url.startsWith('/api/media/face/')) return false;
    const filename = url.slice('/api/media/face/'.length);
    if (!filename || filename.includes('/')) return false;
    const source = faceAssetSource(filename);
    return Boolean(source && !vaultedMediaUrl(source, req));
  }

  function visiblePersonCover(url, faces, pinnedCoverFaceId, req) {
    if (!url) return null;
    const cover =
      (pinnedCoverFaceId && faces.find((face) => face.id === pinnedCoverFaceId)) ||
      faces.reduce(
        (best, face) => ((face.qualityScore || 0) > (best?.qualityScore || 0) ? face : best),
        null,
      );
    return cover?.mediaUrl && !vaultedMediaUrl(cover.mediaUrl, req) ? url : null;
  }

  function visiblePerson(person, req, personDetails = null) {
    if (!vaultConfigured || isVaultUnlocked(req)) return person;
    const { _identityHandle, _pinnedCoverFaceId, ...publicPerson } = person;
    const mediaUrls = (person.mediaUrls || []).filter((url) => !vaultedMediaUrl(url, req));
    if (!mediaUrls.length && (person.mediaUrls || []).length) return null;
    const details = personDetails || getPersonWithFaces(person.id);
    const allFaces = Array.isArray(details?.faces) ? details.faces : null;
    const visibleFaces = allFaces?.filter((face) => !vaultedMediaUrl(face.mediaUrl, req)) || [];
    const hasHiddenMedia = mediaUrls.length !== (person.mediaUrls || []).length;
    const sourceHandles = [
      ...new Set(visibleFaces.map((face) => face.sourceHandle).filter(Boolean)),
    ];
    const identityHandle =
      details?.identityHandle || _identityHandle || person.identityHandle || null;
    const visibleIdentityHandle = sourceHandles.includes(identityHandle) ? identityHandle : null;
    const hiddenIdentity = Boolean(identityHandle && !visibleIdentityHandle);
    const nameSource = details?.nameSource || person.nameSource;
    const hiddenHandleName =
      person.name?.startsWith('@') &&
      (hiddenIdentity ||
        (person.sourceHandles || []).some(
          (handle) => handle.toLowerCase() === person.name.slice(1).toLowerCase(),
        ));
    return {
      ...publicPerson,
      name: hiddenHandleName && nameSource !== 'custom' ? 'Person' : person.name,
      faceUrl:
        allFaces && _pinnedCoverFaceId !== undefined
          ? visiblePersonCover(person.faceUrl, allFaces, _pinnedCoverFaceId, req)
          : faceAssetVisible(person.faceUrl, req)
            ? person.faceUrl
            : null,
      mediaUrls,
      count: allFaces ? visibleFaces.length : mediaUrls.length,
      sourceHandles,
      identityHandle: visibleIdentityHandle,
      isUnidentified:
        sourceHandles.length === 0 &&
        !visibleIdentityHandle &&
        (hasHiddenMedia ? nameSource !== 'custom' : person.isUnidentified),
      favorite: hasHiddenMedia ? false : person.favorite,
      qualityReviewedAt: hasHiddenMedia ? null : person.qualityReviewedAt,
      confidence: hasHiddenMedia ? null : person.confidence,
      jid: hasHiddenMedia ? null : person.jid,
      faces: allFaces
        ? visibleFaces.map(({ sourceHandle: _sourceHandle, ...face }) => face)
        : undefined,
    };
  }

  function faceAssetStaticGuard(req, relativePath) {
    if (!vaultConfigured || isVaultUnlocked(req)) return null;
    const filename = String(relativePath || '').replace(/^\/+/, '');
    if (!filename || filename.includes('/')) return null;
    const source = faceAssetSource(filename);
    return source && !vaultedMediaUrl(source, req)
      ? null
      : { status: 403, body: { error: 'vault locked' } };
  }

  function mediaThumbStaticGuard(req, relativePath) {
    if (!vaultConfigured || isVaultUnlocked(req)) return null;
    const filename = String(relativePath || '').replace(/^\/+/, '');
    if (!/^grid-[a-f0-9]{40}\.jpg$/.test(filename)) return null;
    const source = req.query?.source;
    if (source !== undefined) {
      if (typeof source !== 'string') return { status: 400, body: { error: 'invalid source' } };
      const target = resolveMediaPath(mediaDataDir, source, { decoded: true });
      const expected = `grid-${crypto
        .createHash('sha1')
        .update(target?.rel || '')
        .digest('hex')}.jpg`;
      if (!target || expected !== filename) {
        return { status: 400, body: { error: 'invalid source' } };
      }
      return vaultStore.findMediaItem(mediaDataDir, target.rel)
        ? { status: 403, body: { error: 'vault locked' } }
        : null;
    }
    return vaultStore.findThumbnailMediaItem(mediaDataDir, filename)
      ? { status: 403, body: { error: 'vault locked' } }
      : null;
  }

  // Only pass unambiguous, scanner-compatible identities to delete callbacks.
  // In particular, decoded separators and symlink components must not select
  // a different file from the one checked for Vault membership.
  function deleteTarget(url) {
    if (typeof url !== 'string' || !url.startsWith('/media-files/')) return null;
    const encoded = url.slice('/media-files/'.length);
    let parts;
    try {
      parts = encoded.split('/').map(decodeURIComponent);
    } catch {
      return null;
    }
    if (parts.some((part) => !part || part.startsWith('.') || /[\\/\0]/.test(part))) return null;
    let current = path.resolve(mediaDataDir);
    for (const part of parts) {
      current = path.join(current, part);
      try {
        if (fs.lstatSync(current).isSymbolicLink()) return null;
      } catch (err) {
        if (err.code === 'ENOENT') break;
        throw err;
      }
    }
    return {
      rel: parts.join('/'),
      url: `/media-files/${parts.map(encodeURIComponent).join('/')}`,
    };
  }

  // Maintenance inventory includes Vault files, so require its independent unlock.
  function maintenanceFiles(req) {
    if (!isVaultUnlocked(req)) throw new Error('Unlock Vault before inspecting the whole library.');
    fs.accessSync(mediaDataDir, fs.constants.R_OK);
    const files = [];
    scanMediaDir(mediaDataDir, mediaDataDir, files);
    return files;
  }
  if (typeof reconcileLibrary === 'function') {
    const reconcile = (repair) => (req, res) => {
      try {
        const files = maintenanceFiles(req);
        const report = reconcileLibrary(files, repair, req.body || {});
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
        const files = maintenanceFiles(req);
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
  let similarState = { state: 'idle', done: 0, total: 0 };
  let similarController;
  let similarLoaded = false;
  router.get('/similar-shots', (req, res) => {
    if (!isVaultUnlocked(req)) return res.status(403).json({ error: 'Unlock Vault first' });
    if (!similarLoaded && similarState.state === 'idle') {
      try {
        const report = similarShots.loadReport(mediaDataDir);
        if (report) similarState = { state: 'complete', ...report };
        similarLoaded = true;
      } catch (error) {
        return res.status(500).json({ error: error.message });
      }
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
    res.json({
      ...summary,
      groupCount: groups.length,
      offset,
      groups: groups.slice(offset, offset + limit),
    });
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
      similarShots
        .scan(
          files,
          mediaDataDir,
          threshold,
          (progress) => {
            similarState = { state: 'running', ...progress };
          },
          similarController.signal,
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

  if (facesDir) {
    router.use('/face', staticFactory(facesDir, faceAssetStaticGuard));
  }

  // TikTok download cover/avatar thumbnails (lib/mediaMeta.js) — re-hosted
  // locally since TikTok's own CDN URLs for these are signed and expire.
  if (mediaThumbsDir) {
    router.use('/media-thumbs', staticFactory(mediaThumbsDir, mediaThumbStaticGuard));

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
    // A regex route accepts the rest of the path in one capture. Both
    // routers decode that capture before passing it to the handler.
    router.get(/^\/thumb\/(.+)$/, async (req, res) => {
      // Both routers decode the captured parameter once before invoking us.
      const target = resolveMediaPath(mediaDataDir, req.params[0] || '', { decoded: true });
      if (!target) return res.status(400).json({ error: 'invalid path' });
      const fallback = () => res.redirect(302, target.url);
      if (!isVaultUnlocked(req) && vaultStore.findMediaItem(mediaDataDir, target.rel)) {
        return res.status(403).json({ error: 'vault locked' });
      }
      const ext = path.extname(target.absolute).toLowerCase();
      const type = mediaExts.get(ext);
      if (!type || !target.exists) return fallback();

      const thumbUrl = await thumbnailer.getOrCreateThumb(
        target.absolute,
        target.rel,
        type,
        mediaThumbsDir,
      );
      if (thumbUrl) return res.redirect(302, thumbUrl);
      fallback();
    });
  }

  // Clamp to sane bounds so a bogus/huge ?limit= can't force a giant
  // response or (with limit=0) an infinite "load more" loop client-side.
  const DEFAULT_PAGE_SIZE = 60;
  const MAX_PAGE_SIZE = 200;
  function parsePageParams(req) {
    const limit = Math.min(
      MAX_PAGE_SIZE,
      Math.max(1, Number.parseInt(req.query.limit, 10) || DEFAULT_PAGE_SIZE),
    );
    const offset = Math.max(0, Number.parseInt(req.query.offset, 10) || 0);
    return { limit, offset };
  }

  function sortMediaFiles(files, sort) {
    if (sort === undefined) return files;
    if (!new Set(['date-desc', 'date-asc', 'name']).has(sort)) return null;
    const sorted = files.slice();
    // scanMediaDir's contract is newest-first using post date with mtime as
    // its fallback. Reversing preserves that fallback for local files which
    // intentionally do not expose an internal mtime field in the API.
    if (sort === 'date-asc') sorted.reverse();
    else if (sort === 'name') {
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

  // Lightweight, unpaginated id+name list for the "Merge into…" dropdown —
  // /persons is deliberately paginated/clamped (see parsePageParams) so a
  // UI browsing the persons grid never has to render everyone at once,
  // but that means the currently-loaded page is *not* the full person
  // list once pagination is in play, and merge needs to target anyone,
  // not just whoever happens to be on screen. id+name only keeps this
  // cheap even with many persons.
  router.get('/persons-names', (req, res) => {
    try {
      res.json({
        persons: getPersons()
          .map((person) => visiblePersonName(person, req))
          .filter(Boolean),
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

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
        scanMediaDir(mediaDataDir, mediaDataDir, files);
        const mediaFiles = vaultStore.decorate(files);
        const vaultUnlocked = isVaultUnlocked(req);
        const needsCoverage = collections.some((item) => item.filters?.coverage);
        const coverage = needsCoverage ? getFaceCoverage() : { indexed: [], detected: [] };
        const indexed = new Set(coverage.indexed);
        const detected = new Set(coverage.detected);
        const counts = {};
        for (const collection of collections) {
          const filters = collection.filters || {};
          if (filters.vault === 'vaulted' && !vaultUnlocked) {
            counts[collection.id] = null;
            continue;
          }
          const matchesDate = datePredicate(filters.date, req.query.dateOffset);
          const search = (filters.search || '').trim().toLowerCase();
          counts[collection.id] = mediaFiles.filter((file) => {
            if (!vaultUnlocked && file.vaultId) return false;
            if (filters.vault === 'vaulted' && !file.vaultId) return false;
            if (filters.vault === 'unvaulted' && file.vaultId) return false;
            if (filters.type && file.type !== filters.type) return false;
            if (!matchesDate(file.createdAt)) return false;
            if (filters.tag && !hasTag(file.description, filters.tag)) return false;
            if (filters.coverage) {
              const state = detected.has(file.url)
                ? 'faces'
                : indexed.has(file.url)
                  ? 'no-faces'
                  : 'unscanned';
              if (state !== filters.coverage) return false;
            }
            if (!search) return true;
            const name = decodeURIComponent(file.url.split('/').pop() || file.url).toLowerCase();
            const details = [file.author?.name, file.author?.handle, file.description]
              .filter(Boolean)
              .join(' ')
              .toLowerCase();
            return name.includes(search) || details.includes(search);
          }).length;
        }
        res.json({ collections, counts });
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

  // Reverse lookup for the lightbox's metadata panel: which persons does
  // this one media file's faces belong to. faceIndexer.js only tracks the
  // forward direction (person.mediaUrls), so this scans every person's
  // mediaUrls for an exact match rather than adding a second index for
  // what's a rare, on-demand lookup (opening the panel), not a hot path.
  router.get('/media-faces', (req, res) => {
    try {
      const { url } = req.query;
      if (!url || typeof url !== 'string') {
        return res.status(400).json({ error: 'url required' });
      }
      if (!isVaultUnlocked(req) && vaultedMediaUrl(url, req)) return res.json({ persons: [] });
      const persons = getPersons()
        .filter((p) => (p.mediaUrls || []).includes(url))
        .map((person) => visiblePerson(person, req))
        .filter(Boolean)
        .map((p) => ({ id: p.id, name: p.name, faceUrl: p.faceUrl }));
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
      if (!vaultConfigured || isVaultUnlocked(req))
        return res.json(getDuplicatePersonSuggestions());
      const visibleIds = getPersons()
        .filter((person) => (person.mediaUrls || []).every((url) => !vaultedMediaUrl(url, req)))
        .map((person) => person.id);
      res.json(getDuplicatePersonSuggestions({ personIds: visibleIds }));
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });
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
      matchesDate = datePredicate(req.query.date, req.query.dateOffset);
    } catch (err) {
      return res.status(400).json({ error: err.message });
    }
    try {
      const vaultLocked = vaultConfigured && !isVaultUnlocked(req);
      const faceDetailsByPerson =
        vaultLocked && typeof getAllPersonFaceDetails === 'function' ? new Map() : null;
      if (faceDetailsByPerson) {
        for (const face of getAllPersonFaceDetails()) {
          const faces = faceDetailsByPerson.get(face.personId) || [];
          faces.push(face);
          faceDetailsByPerson.set(face.personId, faces);
        }
      }
      let all = getPersons(vaultLocked ? { includeVaultIdentity: true } : undefined)
        .map((person) =>
          visiblePerson(
            person,
            req,
            faceDetailsByPerson
              ? {
                  identityHandle: person._identityHandle,
                  nameSource: person.nameSource,
                  _pinnedCoverFaceId: person._pinnedCoverFaceId,
                  faces: faceDetailsByPerson.get(person.id) || [],
                }
              : null,
          ),
        )
        .filter(Boolean);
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
      if (req.query.minCount !== undefined) {
        const minCount = Number(req.query.minCount);
        if (!Number.isFinite(minCount)) {
          return res.status(400).json({ error: 'minCount must be a number' });
        }
        all = all.filter((p) => (p.count || 0) >= minCount);
      }
      // Opt-in, same shape as minCount above — the People toolbar's
      // "Favorites only" checkbox.
      if (req.query.favoritesOnly === 'true') {
        all = all.filter((p) => p.favorite);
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
        if (!['unreviewed', 'reviewed', 'all'].includes(req.query.qualityReview)) {
          return res
            .status(400)
            .json({ error: 'qualityReview must be unreviewed, reviewed, or all' });
        }
        if (req.query.qualityReview !== 'all') {
          all = all.filter((p) =>
            req.query.qualityReview === 'reviewed'
              ? Boolean(p.qualityReviewedAt)
              : !p.qualityReviewedAt,
          );
        }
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
      } else if (req.query.sort !== undefined) {
        return res.status(400).json({ error: "sort must be 'count' or 'latest'" });
      }
      const { limit, offset } = parsePageParams(req);
      res.json({
        persons: all.slice(offset, offset + limit),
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
      if (typeof req.body?.reviewed !== 'boolean') {
        return res.status(400).json({ error: 'reviewed must be boolean' });
      }
      try {
        if (!setPersonQualityReviewed(req.params.id, req.body.reviewed)) {
          return res.status(404).json({ error: 'Unidentified person not found' });
        }
        onInboxReviewed();
        res.json({ success: true, reviewed: req.body.reviewed });
      } catch (err) {
        res.status(500).json({ error: err.message });
      }
    });
  }

  // Person detail page (public/person.html) — everything that page needs
  // in one call: the person plus their mediaUrls resolved to {url, type}
  // pairs (mediaUrls on the person object is bare URLs; the client needs
  // to know image vs video to pick <img> vs <video>).
  router.get('/persons/:id', (req, res) => {
    try {
      const rawPerson = getPersonWithFaces(req.params.id);
      if (!rawPerson) return res.status(404).json({ error: 'Person not found' });
      const person = visiblePerson(rawPerson, req, rawPerson);
      if (!person) return res.status(404).json({ error: 'Person not found' });
      const allMeta = mediaMeta.getAllMediaMeta();
      const { limit, offset } = parsePageParams(req);
      const vaultUnlocked = isVaultUnlocked(req);
      const allUrls = person.mediaUrls || [];
      const faces = (person.faces || [])
        .filter((face) => vaultUnlocked || faceAssetVisible(face.cropUrl, req))
        .map(({ sourceHandle: _sourceHandle, ...face }) => face);
      // Hydrate every one of this person's files (not just the requested
      // page) — a ?tag= filter and the aggregate tag list below both need
      // to see descriptions across all of them, not whatever page happens
      // to be loaded. Still cheap: a person's own media is a small slice
      // of the whole library, unlike /media-list's full-library scan.
      const allFiles = allUrls.map((url) => {
        let decodedUrl = url;
        try {
          decodedUrl = decodeURIComponent(url);
        } catch {
          // malformed percent-encoding — fall back to the raw url
        }
        const ext = path.extname(decodedUrl).toLowerCase();
        const out = { url, type: mediaExts.get(ext) || 'image' };
        // Same key mediaScanner.js merges by: the file's plain
        // (decoded) path relative to ROLLCALL_MEDIA_DIR.
        const rel = decodedUrl.startsWith('/media-files/')
          ? decodedUrl.slice('/media-files/'.length)
          : null;
        return mediaMeta.applyMediaMeta(out, rel ? allMeta[rel] : null);
      });
      // person.mediaUrls is in indexing order, not post-date order, so unlike
      // the library scan it isn't newest-first already — sortMediaFiles's
      // date-desc/date-asc rely on that contract, so establish it here.
      const dated = allFiles.map((file) => ({ file, at: mediaUpdatedAt(file.url, allMeta) }));
      dated.sort((a, b) => b.at - a.at);
      allFiles.splice(0, allFiles.length, ...dated.map((entry) => entry.file));
      const tags = collectTagCounts(allFiles);
      if (req.query.tag !== undefined && typeof req.query.tag !== 'string') {
        return res.status(400).json({ error: 'tag must be a single string value' });
      }
      const tag = req.query.tag;
      let matched = tag ? allFiles.filter((f) => hasTag(f.description, tag)) : allFiles;
      matched = sortMediaFiles(matched, req.query.sort);
      if (!matched) {
        return res.status(400).json({
          error: 'sort must be one of: date-desc, date-asc, name',
        });
      }
      const total = matched.length;
      const files = matched.slice(offset, offset + limit);
      let faceUrl = person.faceUrl;
      if (!faceAssetVisible(faceUrl, req)) {
        const visibleCover =
          faces.find((face) => face.isCover) ||
          [...faces].sort((a, b) => (b.qualityScore || 0) - (a.qualityScore || 0))[0];
        faceUrl = visibleCover?.cropUrl || null;
      }
      res.json({
        id: person.id,
        name: person.name,
        faceUrl,
        count: person.count,
        jid: person.jid,
        confidence: person.confidence,
        identityHandle: person.identityHandle,
        sourceHandles: person.sourceHandles,
        favorite: person.favorite,
        faces,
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
      if (!vaultConfigured || isVaultUnlocked(req)) return res.json(coverage);
      return res.json({
        indexed: coverage.indexed.filter((url) => !vaultedMediaUrl(url, req)),
        detected: coverage.detected.filter((url) => !vaultedMediaUrl(url, req)),
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.get('/index-status', (req, res) => {
    const status = facesStatus();
    if (!vaultConfigured || isVaultUnlocked(req)) return res.json(status);
    res.json({ ...status, total: null, done: null, error: null, clusterRetries: null });
  });

  // Recursive on-disk size of mediaDataDir, for the sidebar's storage
  // indicator. Deliberately sums every file (not just MEDIA_EXTS) so it
  // reflects actual disk usage, not just what the media grid shows.
  function dirSizeBytes(dir, excludedPaths = new Set()) {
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
        total += dirSizeBytes(full, excludedPaths);
      } else if (entry.isFile()) {
        if (excludedPaths.has(path.resolve(full))) continue;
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
      const excludedPaths = new Set(
        vaultConfigured && !isVaultUnlocked(req)
          ? vaultStore.getPrivateStoragePaths(mediaDataDir)
          : [],
      );
      res.json({ mediaBytes: dirSizeBytes(mediaDataDir, excludedPaths) });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Lists what's currently in mediaDataDir without triggering an index
  // build — for a UI that wants to show what's there (e.g. right after a
  // download) even before "Scan & index" has run on it.
  router.get('/media-list', (req, res) => {
    let matchesDate;
    try {
      matchesDate = datePredicate(req.query.date, req.query.dateOffset);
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
      scanMediaDir(mediaDataDir, mediaDataDir, files);
      const vaultFiles = vaultStore.decorate(files).filter((file) => matchesDate(file.createdAt));
      // req.query.search is an array when the query string repeats the
      // key (?search=a&search=b) — .trim() on that throws, so validate
      // the type first rather than letting it fall through to a 500.
      if (req.query.search !== undefined && typeof req.query.search !== 'string') {
        return res.status(400).json({ error: 'search must be a single string value' });
      }
      const search = (req.query.search || '').trim().toLowerCase();
      // Matches filename plus whatever TikTok metadata the file carries
      // (author name/handle, caption) — a raw filename is usually just an
      // opaque TikTok id, so filename-only search rarely found anything.
      let filtered = search
        ? vaultFiles.filter((f) => {
            const name = decodeURIComponent(f.url.split('/').pop() || f.url).toLowerCase();
            if (name.includes(search)) return true;
            const haystack = [f.author?.name, f.author?.handle, f.description]
              .filter(Boolean)
              .join(' ')
              .toLowerCase();
            return haystack.includes(search);
          })
        : vaultFiles;
      if (req.query.tag !== undefined) {
        if (typeof req.query.tag !== 'string') {
          return res.status(400).json({ error: 'tag must be a single string value' });
        }
        const tag = req.query.tag;
        filtered = filtered.filter((f) => hasTag(f.description, tag));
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
        const { indexed, detected } = getFaceCoverage();
        const indexedSet = new Set(indexed);
        const detectedSet = new Set(detected);
        filtered = filtered.filter((f) => {
          if (detectedSet.has(f.url)) return req.query.coverage === 'faces';
          if (indexedSet.has(f.url)) return req.query.coverage === 'no-faces';
          return req.query.coverage === 'unscanned';
        });
      }
      // A locked vault must not leak vaulted files through the *unfiltered*
      // list either (not just a rejected ?vault=vaulted) — strip them here,
      // before vaultCounts is computed, so the count itself doesn't reveal
      // how many are hidden.
      const vaultUnlocked = isVaultUnlocked(req);
      if (!vaultUnlocked) filtered = filtered.filter((f) => !f.vaultId);
      const vaultCounts = {
        vaulted: filtered.filter((f) => f.vaultId).length,
        unvaulted: filtered.filter((f) => !f.vaultId).length,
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
        filtered = filtered.filter((f) =>
          req.query.vault === 'vaulted' ? Boolean(f.vaultId) : !f.vaultId,
        );
      }
      if (req.query.inbox !== undefined) {
        if (!['unreviewed', 'reviewed', 'all'].includes(req.query.inbox)) {
          return res.status(400).json({ error: 'inbox must be one of: unreviewed, reviewed, all' });
        }
        filtered = filtered.filter((file) => file.provenance?.arrivedAt > 0);
        if (req.query.inbox !== 'all')
          filtered = filtered.filter((file) =>
            req.query.inbox === 'reviewed' ? Boolean(file.inboxReviewedAt) : !file.inboxReviewedAt,
          );
      }
      const typeCounts = {
        image: filtered.filter((f) => f.type === 'image').length,
        video: filtered.filter((f) => f.type === 'video').length,
      };
      if (req.query.type !== undefined) {
        if (typeof req.query.type !== 'string') {
          return res.status(400).json({ error: 'type must be a single string value' });
        }
        if (!['image', 'video'].includes(req.query.type)) {
          return res.status(400).json({ error: 'type must be one of: image, video' });
        }
        filtered = filtered.filter((f) => f.type === req.query.type);
      }
      filtered = sortMediaFiles(filtered, req.query.sort);
      if (!filtered) {
        return res.status(400).json({
          error: 'sort must be one of: date-desc, date-asc, name',
        });
      }
      if (req.query.inbox !== undefined) {
        filtered.sort(
          (a, b) => b.provenance.arrivedAt - a.provenance.arrivedAt || a.url.localeCompare(b.url),
        );
      }
      const { limit, offset } = parsePageParams(req);
      res.json({
        files: filtered.slice(offset, offset + limit),
        total: filtered.length,
        vaultCounts,
        typeCounts,
        offset,
        limit,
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
      scanMediaDir(mediaDataDir, mediaDataDir, files);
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

  // Library-wide hashtag list (caption text, not a stored tag field —
  // see extractHashtags()), with per-tag file counts. Independent of
  // /media-list's search/tag/pagination params so a "browse by tag" UI
  // always sees every tag, not just ones on the currently filtered page.
  router.get('/tags', (req, res) => {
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
      scanMediaDir(mediaDataDir, mediaDataDir, files);
      // Albums open into the Library, which never shows vaulted files, so
      // they don't count here either; a cover must never come from the Vault.
      const library = vaultStore.decorate(files).filter((file) => !file.vaultId);
      res.json({ tags: collectTagCounts(library, { covers: true }) });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Body-carried url (not a path param) — a media path can contain slashes
  // (subdirectories), which a single :param segment can't hold.
  router.delete('/media', (req, res) => {
    const { url } = req.body || {};
    if (!url || typeof url !== 'string') {
      return res.status(400).json({ error: 'url required' });
    }
    let prepared = [];
    let target;
    try {
      target = deleteTarget(url);
      if (!target) return res.status(400).json({ error: 'invalid media url' });
      const items = vaultStore.findDeleteItems(mediaDataDir, target.rel);
      if (items.length && !isVaultUnlocked(req)) {
        return res.status(403).json({ error: 'vault locked' });
      }
      for (const item of items) {
        prepared.push(vaultStore.prepareDelete(mediaDataDir, target.url, item));
      }
    } catch (err) {
      for (const item of prepared) vaultStore.abortDelete(item);
      return res.status(409).json({ error: err.message });
    }
    let result;
    try {
      result = deleteMediaFile(target.url);
    } catch (err) {
      for (const item of prepared) vaultStore.abortDelete(item);
      throw err;
    }
    if (!result.ok) {
      for (const item of prepared) vaultStore.abortDelete(item);
      return res.status(result.status || 400).json({ error: result.error });
    }
    for (const item of prepared) vaultStore.completeDelete(item);
    // Best-effort: the file and rollcall-index.json are already durably
    // deleted above — there's no meaningful rollback for an already-
    // deleted file, so a media-meta.json hiccup here shouldn't turn a
    // successful delete into a reported failure.
    try {
      mediaMeta.deleteMediaMeta(target.rel);
    } catch (err) {
      logger.warn(`[rollcallRoutes] deleteMediaMeta(${result.rel}) failed: ${err.message}`);
    }
    res.json({ success: true });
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
      const prepared = new Map();
      const targets = [];
      const lookup = new Map();
      try {
        for (const url of urls) {
          let target = deleteTarget(url);
          if (target) {
            if (lookup.has(target.url)) target = lookup.get(target.url);
            else {
              target.items = vaultStore.findDeleteItems(mediaDataDir, target.rel);
              lookup.set(target.url, target);
            }
          }
          if (target?.items.length && !isVaultUnlocked(req)) {
            return res.status(403).json({ error: 'vault locked' });
          }
          targets.push(target);
        }
        for (const target of targets) {
          for (const item of target?.items || []) {
            if (!prepared.has(item.id)) {
              prepared.set(item.id, vaultStore.prepareDelete(mediaDataDir, target.url, item));
            }
          }
        }
      } catch (err) {
        for (const item of prepared.values()) vaultStore.abortDelete(item);
        return res.status(409).json({ error: err.message });
      }
      let result;
      try {
        const validUrls = targets.filter(Boolean).map((target) => target.url);
        result = validUrls.length
          ? deleteMediaFiles(validUrls)
          : { ok: true, deleted: 0, total: 0, results: [] };
      } catch (err) {
        for (const item of prepared.values()) vaultStore.abortDelete(item);
        throw err;
      }
      if (!result.ok) {
        for (const item of prepared.values()) vaultStore.abortDelete(item);
        return res.status(result.status || 400).json(result);
      }
      let validIndex = 0;
      const results = targets.map((target, index) =>
        target
          ? { ...result.results[validIndex++], url: urls[index] }
          : { url: urls[index], ok: false, status: 400, error: 'invalid media url' },
      );
      const successful = new Set();
      for (let i = 0; i < targets.length; i++) {
        if (results[i].ok) for (const item of targets[i].items) successful.add(item.id);
      }
      for (const [id, item] of prepared) {
        if (successful.has(id)) vaultStore.completeDelete(item);
        else vaultStore.abortDelete(item);
      }
      // Clean up media metadata for each successfully deleted item.
      for (let i = 0; i < results.length; i++) {
        if (results[i].ok && targets[i]) {
          try {
            mediaMeta.deleteMediaMeta(targets[i].rel);
          } catch (err) {
            logger.warn(
              `[rollcallRoutes] deleteMediaMeta(${targets[i].rel}) failed: ${err.message}`,
            );
          }
        }
      }
      res.json({ ...result, total: urls.length, results });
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
    if (!isVaultUnlocked(req)) return res.status(403).json({ error: 'Unlock Vault first' });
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
    if (!isVaultUnlocked(req)) return res.status(403).json({ error: 'Unlock Vault first' });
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
      .then(() =>
        dedupScanner.scanWithReport(mediaDataDir, files, undefined, {
          onProgress(progress) {
            dupeScanState = { state: 'running', ...progress };
          },
        }),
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
    const allFiles = [];
    scanMediaDir(mediaDataDir, mediaDataDir, allFiles);
    const files =
      vaultConfigured && !isVaultUnlocked(req)
        ? vaultStore.decorate(allFiles).filter((file) => !file.vaultId)
        : allFiles;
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

  async function validateUploadedMedia(filePath, ext, type) {
    if (type === 'image') {
      await sharp(filePath).metadata();
      return;
    }
    const header = fs.readFileSync(filePath).subarray(0, 4096);
    const isIsoBaseMedia = ['.mp4', '.mov'].includes(ext) && header.includes(Buffer.from('ftyp'));
    const isMatroska =
      ['.webm', '.mkv'].includes(ext) &&
      header.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]));
    if (!isIsoBaseMedia && !isMatroska)
      throw new Error('file contents do not match a supported video format');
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

      const removeTempFiles = () => {
        return fs.promises.rm(uploadTempDir, {
          recursive: true,
          force: true,
          maxRetries: 10,
          retryDelay: 50,
        });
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

      void (async () => {
        const uploaded = [];
        const importJobId = crypto.randomUUID();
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
                url: `/media-files/${encodeURIComponent(duplicate.storageName)}`,
                type: duplicate.type,
                duplicate: true,
                indexStatus: duplicate.indexStatus,
              });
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
            mediaMeta.setMediaMeta(filename, { createdAt: item.uploadedAt });
            mediaMeta.recordImport(filename, {
              method: 'upload',
              arrivedAt: item.uploadedAt,
              importJobId,
              originalName,
            });
            uploaded.push({
              id: item.id,
              vaultId: item.id,
              url: `/media-files/${encodeURIComponent(filename)}`,
              type,
              indexStatus: item.indexStatus,
            });
          }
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

        const filesToIndex = uploaded.filter((file) => file.vaultId);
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

  router.post('/vault/adopt', async (req, res) => {
    const urls = req.body?.urls;
    if (!Array.isArray(urls) || !urls.length) {
      return res.status(400).json({ error: 'urls must be a non-empty array' });
    }
    if (urls.length > 200) {
      return res.status(400).json({ error: 'a maximum of 200 files can be adopted at once' });
    }

    const indexedUrls = new Set();
    if (typeof getFaceCoverage === 'function') {
      try {
        for (const url of getFaceCoverage().indexed || []) indexedUrls.add(url);
      } catch {
        // Adoption remains safe when coverage is unavailable; those items stay queued.
      }
    }

    const adopted = [];
    const duplicates = [];
    const skipped = [];
    for (const url of urls) {
      const target =
        typeof url === 'string' && url.startsWith('/media-files/')
          ? resolveMediaPath(mediaDataDir, url.slice('/media-files/'.length))
          : null;
      if (!target) {
        skipped.push({ url, reason: 'invalid media URL' });
        continue;
      }
      const { rel } = target;
      const existing = vaultStore.findMediaItem(mediaDataDir, rel, { activeOnly: true });
      if (existing) {
        skipped.push({ url, reason: 'already vaulted', id: existing.id });
        continue;
      }
      const ext = path.extname(rel).toLowerCase();
      const type = mediaExts.get(ext);
      if (!type) {
        skipped.push({ url, reason: 'unsupported media type' });
        continue;
      }
      const source = target.absolute;
      if (!target.exists) {
        skipped.push({ url, reason: 'file is missing' });
        continue;
      }
      const sha256 = await hashFile(source);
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
        indexStatus: indexedUrls.has(target.url) || indexedUrls.has(url) ? 'indexed' : 'queued',
      });
      adopted.push({ id: item.id, url: target.url, type, indexStatus: item.indexStatus });
    }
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

  router.post('/vault/items/:id/restore', (req, res) => {
    if (!isVaultUnlocked(req)) return res.status(403).json({ error: 'vault locked' });
    try {
      const item = vaultStore.restore(mediaDataDir, req.params.id);
      if (!item) return res.status(404).json({ error: 'vault item not found' });
      const type = mediaExts.get(path.extname(item.storageName).toLowerCase());
      const file = {
        vaultId: item.id,
        url: `/media-files/${encodeURIComponent(item.storageName)}`,
        type,
      };
      enqueueScan([file]);
      res.json({ item: vaultStore.publicItem(item), indexing: true });
    } catch (err) {
      res.status(409).json({ error: err.message });
    }
  });

  router.patch('/persons/:id', (req, res) => {
    const { name, mergeInto, jid, favorite } = req.body;
    if (mergeInto) {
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
    // Toggle-only, same contract as POST /favorites (media) — `favorite`'s
    // own value is ignored, only its presence matters, so the client
    // doesn't need to know the current state to flip it.
    if (favorite !== undefined) {
      if (typeof toggleFavoritePerson !== 'function') {
        return res.status(503).json({ error: 'favorites_disabled' });
      }
      if (vaultConfigured && !isVaultUnlocked(req)) {
        const person = getPersons().find((item) => item.id === req.params.id);
        if (person && (person.mediaUrls || []).some(vaultedMediaUrl)) {
          return res.status(403).json({ error: 'Unlock Vault first' });
        }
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
    const ok = deletePerson(req.params.id);
    if (!ok) return res.status(404).json({ error: 'Person not found' });
    onInboxReviewed();
    res.json({ success: true });
  });

  // "This crop is wrong" from a person's face-review grid (public/person.js)
  // — durably removes one face detection (see getPersonWithFaces/rejectFace in
  // faceIndexer.js for why this, not a full person-to-person reassignment,
  // is what's safe to ship first). Deleting the last face a person has
  // deletes the person too, mirroring DELETE /persons/:id's own effect —
  // the client's 404 handling for "this person is gone" already covers it.
  router.delete('/faces/:id', (req, res) => {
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
        const favorites = getFavorites();
        res.json({
          favorites:
            vaultConfigured && !isVaultUnlocked(req)
              ? favorites.filter((url) => !vaultedMediaUrl(url, req))
              : favorites,
        });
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
        const favorites = getFavorites().filter(
          (url) => !vaultConfigured || isVaultUnlocked(req) || !vaultedMediaUrl(url, req),
        );
        const media = favorites.map((favUrl) => {
          let decodedUrl = favUrl;
          try {
            decodedUrl = decodeURIComponent(favUrl);
          } catch {
            // malformed percent-encoding — fall back to the raw url
          }
          const ext = path.extname(decodedUrl).toLowerCase();
          const out = { url: favUrl, type: mediaExts.get(ext) || 'image' };
          const rel = decodedUrl.startsWith('/media-files/')
            ? decodedUrl.slice('/media-files/'.length)
            : null;
          return mediaMeta.applyMediaMeta(out, rel ? allMeta[rel] : null);
        });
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
      if (vaultConfigured && !isVaultUnlocked(req) && url.startsWith('/media-files/')) {
        const target = resolveMediaPath(mediaDataDir, url.slice('/media-files/'.length));
        if (target && vaultStore.findMediaItem(mediaDataDir, target.rel)) {
          return res.status(403).json({ error: 'Unlock Vault first' });
        }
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
