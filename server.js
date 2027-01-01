'use strict';

// Standalone HTTP server for this package — meant to run on a Tailscale node
// and be hit directly by clients like clipboard-vault-android. Serves the
// TikTok resolver routes, and (when ROLLCALL_MEDIA_DIR is set) the
// face-indexing API and media files.
// It serves no UI: the browser client is the separate SvelteKit service in web/.
//
// Host apps that already have their own media scanner should keep embedding
// createFaceRoutes() themselves via index.js instead of running this server.

const fs = require('fs');
const { createProfileRecovery } = require('./lib/profileRecovery');
const { createTiktokRoutes } = require('./lib/tiktokRoutes');
const tiktokDownload = require('./lib/tiktokDownload');
const { createFaceRoutes } = require('./lib/faceRoutes');
const { createTelegramRoutes } = require('./lib/telegramRoutes');
const faceIndexer = require('./lib/faceIndexer');
const { createDeferredIndexQueue } = require('./lib/deferredIndexQueue');
const { createServerRoutes, serverMounts, authorizeRequest } = require('./lib/serverRoutes');
const { expressJson, sendResult } = require('./lib/httpTransport');
const mediaMeta = require('./lib/mediaMeta');
const vaultStore = require('./lib/vaultStore');
const { createHttpAuth } = require('./lib/httpAuth');
const { scanMediaDir, listMediaDir, MEDIA_EXTS } = require('./lib/mediaScanner');
const logger = require('./lib/logger');
const config = require('./lib/config');
const sqliteStore = require('./lib/sqliteStore');
const path = require('path');
const thumbnailer = require('./lib/thumbnailer');
const { createCardPictures, CARD_ROUND_OPTIONS } = require('./lib/cardPictures');
const { fillVideoDurations } = require('./lib/videoDurations');
const { pickPhotos } = require('./lib/photoSetPicker');
const { scoreImage } = require('./lib/imageQuality');
const similarShots = require('./lib/similarShots');
const { createForegroundWork } = require('./lib/foregroundWork');
const { createMediaDeletion } = require('./lib/mediaDeletion');
const { createClipIndex, runBackfillRound } = require('./lib/clipIndex');
const telegramUpload = require('./lib/telegramUpload');
const { createTelegramAutoSend } = require('./lib/telegramAutoSend');
const { createOcrIndex, createOcrStatus, OCR_ROUND_OPTIONS } = require('./lib/ocrIndex');
const {
  createSceneIndex,
  sceneHours,
  sceneMode,
  SCENE_ROUND_OPTIONS,
} = require('./lib/sceneIndex');

const PORT = Number(process.env.PORT || 8012);
const ROLLCALL_MEDIA_DIR = process.env.ROLLCALL_MEDIA_DIR || null;

// Defaults to loopback-only so a bare `bun run start` never accidentally exposes
// an unauthenticated API on the LAN/internet. Set HOST to a Tailscale
// address (or 0.0.0.0) to actually serve clients like clipboard-vault-android
// — that requires token or browser-password auth too (enforced below), since
// Tailscale's network ACLs alone aren't this process's only line of defense.
const HOST = process.env.HOST || '127.0.0.1';
const isLoopbackHost = ['127.0.0.1', 'localhost', '::1'].includes(HOST);

const httpAuth = createHttpAuth();
const AUTH_TOKEN = httpAuth.token;
const AUTH_CONFIGURED = httpAuth.configured;
const VAULT_CONFIGURED = httpAuth.vaultConfigured;
const VAULT_SESSION_SECRET = httpAuth.vaultSecret;
const requestHeaders = (req) => ({ get: (name) => req.get(name) });
// faceIndexer.buildIndex() no-ops if a run is already in progress (e.g. the
// UI's "Scan & index" button), silently dropping whatever files a
// concurrent download tried to index — nothing else would ever retry them.
// This queues instead: onDownloaded pushes files here, and the queue drains
// (waiting out any in-progress run) rather than firing a call that gets
// thrown away.
const MAX_INDEX_BATCH_RETRIES = 3;
const INDEX_RETRY_DELAY_MS = 5000;

let pendingIndexFiles = [];
let draining = false;
// Holds batches still failing after the quick retries above.
const deferredIndexQueue = createDeferredIndexQueue(queueForIndexing);

function queueForIndexing(files) {
  pendingIndexFiles.push(...files);
  if (!draining) drainIndexQueue();
}

function tiktokRouteOptions() {
  // One copy, so the download routes and profile recovery can't drift apart on Vault policy.
  const vaultLocked = (req) => VAULT_CONFIGURED && !httpAuth.vaultAuthenticate(requestHeaders(req));
  return {
    downloadDir: ROLLCALL_MEDIA_DIR,
    schedulerStore: sqliteStore,
    vaultLocked,
    historyStore: sqliteStore,
    onDownloaded: ROLLCALL_MEDIA_DIR
      ? (files) => {
          queueForIndexing(files);
          // Auto-send (RC-115) records the post here and sends it once indexed; it never throws.
          telegram?.autoSend.onDownloaded(files);
        }
      : undefined,
    getPersons: faceIndexer.getPersons,
    profileRecovery: createProfileRecovery(sqliteStore, vaultStore, faceIndexer, vaultLocked),
    // isFavoritePerson guards the toggle so a person unfavorited by hand
    // mid-run isn't flipped back on.
    unfavoritePerson: (id) => {
      if (faceIndexer.isFavoritePerson(id)) faceIndexer.toggleFavoritePerson(id);
    },
    followingStore: sqliteStore,
    // Durable so the "twice in a row" rule spans the daily cron runs and
    // the redeploys between them.
    missingAccountStore: {
      get: (id) => sqliteStore.get('tiktok-missing-accounts', id) || 0,
      set: (id, count) => sqliteStore.set('tiktok-missing-accounts', count, id),
      clear: (id) => sqliteStore.remove('tiktok-missing-accounts', id),
    },
  };
}

// Absolute path of a /media-files/ URL inside ROLLCALL_MEDIA_DIR.
const mediaPath = (url) =>
  path.join(ROLLCALL_MEDIA_DIR, decodeURIComponent(url.slice('/media-files/'.length)));

// Send to Telegram (RC-114): off unless the operator sets the Telegram app
// credentials; a malformed value fails startup here rather than at first use.
const TELEGRAM_CONFIG = ROLLCALL_MEDIA_DIR ? telegramUpload.telegramConfig() : undefined;
const telegram = TELEGRAM_CONFIG ? createTelegram(TELEGRAM_CONFIG) : null;

// A library file as {path, kind}, or null for anything that is not one.
function locateMedia(url) {
  if (typeof url !== 'string' || !url.startsWith('/media-files/')) return null;
  let rel;
  try {
    rel = path.posix.normalize(decodeURIComponent(url.slice('/media-files/'.length)));
  } catch {
    return null;
  }
  if (!rel || rel.startsWith('..') || rel.startsWith('/') || rel.includes('\0')) return null;
  if (rel.split('/').some((part) => part.startsWith('.'))) return null;
  const kind = MEDIA_EXTS.get(path.extname(rel).toLowerCase());
  const file = path.resolve(ROLLCALL_MEDIA_DIR, rel);
  if (!kind || !file.startsWith(path.resolve(ROLLCALL_MEDIA_DIR) + path.sep)) return null;
  try {
    // A symlink must not lead out of the media dir.
    const real = fs.realpathSync(file);
    if (!real.startsWith(fs.realpathSync(ROLLCALL_MEDIA_DIR) + path.sep)) return null;
    if (!fs.statSync(real).isFile()) return null;
  } catch {
    return null;
  }
  return { path: file, kind, rel };
}

function createTelegram(config) {
  const sessionStore = telegramUpload.createSessionStore({
    file: path.join(sqliteStore.DATA_DIR, '.telegram-session'),
    secret: process.env.ROLLCALL_SESSION_SECRET,
  });
  let uploads;
  const account = telegramUpload.createTelegramAccount({
    config,
    client: telegramUpload.gramjsClient,
    store: sessionStore,
    // The upload connection uses the same session; close it before logging out.
    beforeLogout: () => uploads.release(),
  });
  uploads = telegramUpload.createTelegramUploads({
    config,
    account,
    client: telegramUpload.gramjsClient,
    store: sqliteStore,
    locate: locateMedia,
    isVaulted: (url) => vaultStore.isVaulted(vaultStore.relFromUrl(url)),
    // One persons read per album, not per file.
    captions: (urls) => {
      const people = faceIndexer.getPersons();
      return urls.map((url) => {
        const located = locateMedia(url);
        const meta = located ? mediaMeta.getMediaMeta(located.rel) : null;
        const person = people.find((p) => p.mediaUrls.includes(url));
        return telegramUpload.captionFor({
          personName: person && !person.isUnidentified ? person.name : null,
          handle: meta?.authorHandle || null,
          sourceUrl: meta?.sourceUrl || null,
          fileName: located ? path.basename(located.rel) : null,
        });
      });
    },
    spoolDir: path.join(sqliteStore.DATA_DIR, '.telegram-spool'),
    log: ({ event, code }) => logger.warn(`${event}: ${code}`),
  });
  const autoSend = createTelegramAutoSend({
    store: sqliteStore,
    uploads,
    connected: () => sessionStore.exists(),
    personExists: (id) =>
      typeof id === 'string' && Boolean(sqliteStore.readFaceIndexEntity('persons', id)),
    personVaulted: (id) => vaultStore.listPeople().some((person) => person.id === id),
    personIdsForHandles: faceIndexer.personIdsForHandles,
    // The post's author and the account it was downloaded from, as Vault capture uses.
    handlesFor: (file) => {
      const located = locateMedia(file.url);
      const meta = located ? mediaMeta.getMediaMeta(located.rel) : null;
      return [file.sourceHandle, meta?.authorHandle, meta?.provenance?.sourceAccount].filter(
        Boolean,
      );
    },
    isVaulted: (url) => vaultStore.isVaulted(vaultStore.relFromUrl(url)),
    vaultHasPeople: () => vaultStore.listPeople().length > 0,
    findChat: async (id) => (await uploads.chats()).chats.find((chat) => chat.id === id),
    log: ({ event, code, count }) =>
      logger.warn(`${event}${code ? `: ${code}` : ''}${count ? ` (${count} file(s))` : ''}`),
  });
  return { account, uploads, autoSend, destination: config.destination };
}

function telegramRouteOptions() {
  return {
    account: telegram?.account,
    uploads: telegram?.uploads,
    autoSend: telegram?.autoSend,
    destination: telegram?.destination,
    vaultLocked: (req) => VAULT_CONFIGURED && !httpAuth.vaultAuthenticate(requestHeaders(req)),
  };
}

// CLIP semantic search (RC-39). Embeds each file's grid thumbnail, the same
// image the Library shows, so a video is represented by its thumbnail frame.
const clipIndex = ROLLCALL_MEDIA_DIR
  ? createClipIndex({
      resolvePath: mediaPath,
      thumbPath: async (absPath, relPath, type) => {
        const thumbUrl = await thumbnailer.getOrCreateThumb(absPath, relPath, type);
        return thumbUrl ? path.join(mediaMeta.THUMBS_DIR, path.basename(thumbUrl)) : null;
      },
    })
  : null;

// Pictures of other scenes in long videos (RC-163), for smart search.
const sceneSearch = clipIndex ? sceneMode(process.env.ROLLCALL_SCENE_SEARCH, logger) : 'off';
const sceneIndex = clipIndex
  ? createSceneIndex({
      resolvePath: mediaPath,
      thumbnailVectorFor: clipIndex.vectorFor,
      isThumbnailFresh: clipIndex.isFresh,
      keepVectors: sceneSearch === 'search',
    })
  : null;
// Whole-frame pictures for the media cards (RC-192).
const cardPictures = ROLLCALL_MEDIA_DIR ? createCardPictures({ resolvePath: mediaPath }) : null;
const showCardPictures =
  Boolean(cardPictures) && process.env.ROLLCALL_CARD_PICTURES?.trim().toLowerCase() !== 'false';
const smartSearch = (text, files, { scenes } = {}) =>
  clipIndex.search(
    text,
    files,
    scenes && sceneSearch === 'search' ? { withScenes: sceneIndex.withScenes } : {},
  );
// Photo sets and similar-shots scans.
const foregroundWork = createForegroundWork();
// Photos picked for another app, such as the albums of Hentai-Park.
const photoImports = createForegroundWork();
const isForegroundBusy = () => foregroundWork.isActive() || photoImports.isActive();
// Uploads being stored and duplicate scans.
const libraryJobs = createForegroundWork();

// Photos from Vault videos that are about to leave the trash (RC-182). Not
// tracked as foreground work, as nobody waits for them.
const trashPhotos =
  ROLLCALL_MEDIA_DIR && config.VAULT_TRASH_PHOTOS
    ? require('./lib/trashPhotos').createTrashPhotos({
        count: config.VAULT_TRASH_PHOTOS,
        keepDays: config.VAULT_TRASH_DAYS,
        mediaDir: ROLLCALL_MEDIA_DIR,
        pickPhotos,
        alert: require('./lib/integrityAlerts').createNtfySender(
          process.env.ROLLCALL_NTFY_URL,
          'Vault trash photos alert',
        ),
        isBusy: isForegroundBusy,
      })
    : null;

// Searchable on-screen text (RC-45): Apple Vision OCR on the sidecar.
const ocrIndex = ROLLCALL_MEDIA_DIR ? createOcrIndex({ resolvePath: mediaPath }) : null;
const ocrEnabled = Boolean(ocrIndex) && process.env.ROLLCALL_OCR_SEARCH !== 'false';
const ocrStatus = createOcrStatus({ enabled: ocrEnabled });

const integrity = ROLLCALL_MEDIA_DIR
  ? require('./lib/mediaIntegrity').createIntegrity(
      ROLLCALL_MEDIA_DIR,
      faceIndexer.integrityInventory,
      require('./lib/integrityAlerts').createIntegrityAlerts(process.env.ROLLCALL_NTFY_URL),
    )
  : null;

const BACKFILL_FIRST_RUN_MS = 60_000;
const BACKFILL_INTERVAL_MS = 10 * 60_000;
// CLIP, OCR and scene rounds in progress; scheduled integrity checks wait for them.
let activeBackfillRounds = 0;

// Keeps an index in step with the media dir: new downloads are processed
// within one interval, deleted files are dropped. A round that is still
// running when the next tick fires is left to finish. `tracker` (OCR only)
// records each round for Maintenance.
function scheduleBackfill(index, roundOptions, tracker) {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    tracker?.roundStarted();
    activeBackfillRounds++;
    try {
      const files = [];
      const scanComplete = scanMediaDir(ROLLCALL_MEDIA_DIR, ROLLCALL_MEDIA_DIR, files);
      const round = await runBackfillRound(index, files, { logger, ...roundOptions, scanComplete });
      tracker?.roundFinished(round, scanComplete);
    } catch (err) {
      logger.warn(`${roundOptions.label || 'clip search'}: backfill round failed: ${err.message}`);
      tracker?.roundFailed();
    } finally {
      running = false;
      activeBackfillRounds--;
    }
  };
  setTimeout(tick, BACKFILL_FIRST_RUN_MS).unref?.();
  setInterval(tick, BACKFILL_INTERVAL_MS).unref?.();
}

// Gives new videos without a length one within an interval (RC-122).
function scheduleVideoDurations() {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await fillVideoDurations({ mediaDir: ROLLCALL_MEDIA_DIR, logger });
    } catch (error) {
      logger.warn(`Reading video lengths failed: ${error.message}`);
    } finally {
      running = false;
    }
  };
  setTimeout(tick, BACKFILL_FIRST_RUN_MS).unref?.();
  setInterval(tick, BACKFILL_INTERVAL_MS).unref?.();
}

const TRASH_CHECK_INTERVAL_MS = 60 * 60_000;

// Deletes Vault files past their keep time for good (RC-172), only when the
// operator switched that on. A regular check rather than a time of day, so
// restarts and time zones do not matter.
function scheduleVaultTrashCleanup() {
  if (!config.VAULT_TRASH_CLEANUP) {
    if (process.env.ROLLCALL_VAULT_TRASH_CLEANUP?.toLowerCase() === 'true')
      logger.warn(
        'ROLLCALL_VAULT_TRASH_DAYS is not a number of days, so the Vault trash is not cleaned up.',
      );
    return;
  }
  const cleanup = require('./lib/vaultTrashCleanup').createVaultTrashCleanup({
    keepDays: config.VAULT_TRASH_DAYS,
    alert: require('./lib/integrityAlerts').createNtfySender(
      process.env.ROLLCALL_NTFY_URL,
      'Vault trash alert',
    ),
  });
  setTimeout(() => cleanup.tick(), BACKFILL_FIRST_RUN_MS).unref?.();
  setInterval(() => cleanup.tick(), TRASH_CHECK_INTERVAL_MS).unref?.();
}

// Works without the cleanup too, as it only ever adds photos.
function scheduleTrashPhotos() {
  if (config.VAULT_TRASH_PHOTOS === null)
    logger.warn(
      'ROLLCALL_VAULT_TRASH_PHOTOS is not a number of photos, so none are saved and videos stay in the Vault trash.',
    );
  if (!trashPhotos) return;
  setTimeout(() => trashPhotos.tick(), BACKFILL_FIRST_RUN_MS).unref?.();
  setInterval(() => trashPhotos.tick(), TRASH_CHECK_INTERVAL_MS).unref?.();
}

// Also without a chat, to tell about recordings that wait for a copy since it
// was switched off.
function scheduleRecordingCopies(chat) {
  const copies = require('./lib/recordingCopies').createRecordingCopies({
    chat: chat || null,
    uploads: telegram?.uploads ?? null,
    alert: require('./lib/integrityAlerts').createNtfySender(
      process.env.ROLLCALL_NTFY_URL,
      'Recording copies alert',
    ),
  });
  setTimeout(() => copies.tick(), BACKFILL_FIRST_RUN_MS).unref?.();
  setInterval(() => copies.tick(), BACKFILL_INTERVAL_MS).unref?.();
}

function scheduleRecordingNotice(ageLimit, hasCopies) {
  const notice = require('./lib/recordingNotice').createRecordingNotice({
    ageLimit,
    hasCopies,
    mediaDir: ROLLCALL_MEDIA_DIR,
    getFavorites: faceIndexer.getFavorites,
    getUnsaved: () => trashPhotos.waiting().unsaved,
    alert: require('./lib/integrityAlerts').createNtfySender(
      process.env.ROLLCALL_NTFY_URL,
      'Notice about recordings',
      { priority: 'default', tags: 'hourglass' },
    ),
  });
  setTimeout(() => notice.tick(), BACKFILL_FIRST_RUN_MS).unref?.();
  setInterval(() => notice.tick(), BACKFILL_INTERVAL_MS).unref?.();
}

// Moves Hentai-Park recordings to the Vault trash when they take up too much of
// the Vault (RC-183) or were no favourite in time, only when the operator set
// both marks or the hours.
function scheduleRecordingCleanup() {
  const {
    cleanupAge,
    cleanupMarks,
    copyChat,
    createRecordingCleanup,
    startAgeLimit,
  } = require('./lib/recordingCleanup');
  const chat = copyChat({
    chat: process.env.ROLLCALL_VAULT_RECORDINGS_TELEGRAM,
    hasTelegram: Boolean(telegram),
  });
  scheduleRecordingCopies(chat);
  if (chat === null) return;
  const trashSettings = {
    hasTrashCleanup: config.VAULT_TRASH_CLEANUP,
    hasTrashPhotos: Boolean(trashPhotos),
  };
  const marks = cleanupMarks({
    start: process.env.ROLLCALL_VAULT_RECORDINGS_START_GB,
    stop: process.env.ROLLCALL_VAULT_RECORDINGS_STOP_GB,
    ...trashSettings,
  });
  const ageLimit = startAgeLimit(
    cleanupAge({ hours: process.env.ROLLCALL_VAULT_RECORDINGS_HOURS, ...trashSettings }),
  );
  if (ageLimit) scheduleRecordingNotice(ageLimit, Boolean(chat));
  if (!marks && !ageLimit) return;
  const cleanup = createRecordingCleanup({
    marks,
    ageLimit,
    needsCopy: Boolean(chat),
    mediaDir: ROLLCALL_MEDIA_DIR,
    deletion: createMediaDeletion(ROLLCALL_MEDIA_DIR, faceIndexer.deleteMediaFiles),
    getFavorites: faceIndexer.getFavorites,
    photos: trashPhotos,
    isBusy: () =>
      faceIndexer.getStatus().running ||
      draining ||
      isForegroundBusy() ||
      libraryJobs.isActive() ||
      integrity.status().running,
    alert: require('./lib/integrityAlerts').createNtfySender(
      process.env.ROLLCALL_NTFY_URL,
      'Vault recordings alert',
    ),
  });
  setTimeout(() => cleanup.tick(), BACKFILL_FIRST_RUN_MS).unref?.();
  setInterval(() => cleanup.tick(), BACKFILL_INTERVAL_MS).unref?.();
}

// The CLIP and OCR loops run independently; each is switched off by its
// env var.
function startBackgroundIndexing() {
  if (ROLLCALL_MEDIA_DIR) {
    try {
      const removed = tiktokDownload.removeOrphanWorkDirs(ROLLCALL_MEDIA_DIR);
      if (removed) logger.info(`Removed ${removed} unfinished download work dir(s)`);
    } catch (error) {
      logger.warn('Could not remove unfinished download work dirs: ' + error.message);
    }
    scheduleVideoDurations();
    scheduleVaultTrashCleanup();
    scheduleTrashPhotos();
    scheduleRecordingCleanup();
  }
  if (integrity)
    setInterval(() => {
      try {
        // A due check waits while other background work reads the library.
        const busy = faceIndexer.getStatus().running || draining || activeBackfillRounds > 0;
        integrity.tick(Date.now(), busy);
      } catch (error) {
        logger.warn('Integrity schedule failed: ' + error.message);
      }
    }, 60000).unref();
  if (telegram)
    telegram.uploads
      .start()
      // Released pending posts are queued only once the queue has cleared its spool.
      .then(() => telegram.autoSend.start())
      .catch((error) => {
        logger.warn('Telegram uploads could not start: ' + error.message);
      });
  if (clipIndex && process.env.ROLLCALL_CLIP_SEARCH !== 'false') scheduleBackfill(clipIndex, {});
  if (ocrEnabled) scheduleBackfill(ocrIndex, OCR_ROUND_OPTIONS, ocrStatus);
  if (!ROLLCALL_MEDIA_DIR) return;
  const isBusy = createIsBusy();
  startSceneBackfill(isBusy);
  // Pictures of deleted files are still removed when it is off.
  if (showCardPictures || cardPictures.hasRows())
    scheduleBackfill(cardPictures, {
      ...CARD_ROUND_OPTIONS,
      enabled: showCardPictures,
      isBusy,
    });
}

// Whether background work on pictures has to wait for something else.
function createIsBusy() {
  const isInHours = sceneHours(process.env.ROLLCALL_SCENE_HOURS_UTC, logger);
  return () =>
    faceIndexer.getStatus().running ||
    draining ||
    foregroundWork.isActive() ||
    (photoImports.isActive() && !isInHours()) ||
    clipIndex.isEmbedding();
}

function startSceneBackfill(isBusy) {
  const enabled = sceneSearch !== 'off';
  if (enabled && process.env.ROLLCALL_CLIP_SEARCH === 'false')
    logger.warn(
      'ROLLCALL_SCENE_SEARCH waits for thumbnail vectors, which ROLLCALL_CLIP_SEARCH=false stops',
    );
  // Rows stored earlier are still cleaned up when it is off.
  // Reads the stored rows now, so that no search has to wait for that.
  const hasRows = sceneIndex.hasRows();
  if (!enabled && !hasRows) return;
  scheduleBackfill(sceneIndex, {
    ...SCENE_ROUND_OPTIONS,
    enabled,
    isReady: clipIndex.isCaughtUp,
    isBusy,
  });
}

const portraits = require('./lib/portraitRefresh').createPortraitJob(
  () => faceIndexer.getStatus().running || draining,
);

function faceRouteOptions() {
  return {
    mediaDataDir: ROLLCALL_MEDIA_DIR,
    scanMediaDir,
    listMediaDir,
    mediaExts: MEDIA_EXTS,
    facesDir: faceIndexer.FACES_DIR,
    mediaThumbsDir: mediaMeta.THUMBS_DIR,
    showCardPictures,
    facesBuildIndex: faceIndexer.buildIndex,
    facesStatus: faceIndexer.getStatus,
    getPersons: faceIndexer.getPersons,
    setPersonQualityReviewed: faceIndexer.setPersonQualityReviewed,
    getFaceCoverage: faceIndexer.getFaceCoverage,
    getAlbumFaces: faceIndexer.getAlbumFaces,
    reconcileLibrary: faceIndexer.reconcileLibrary,
    integrity,
    portraits,
    getOperationHistory: faceIndexer.getOperationHistory,
    getDuplicatePersonSuggestions: faceIndexer.getDuplicatePersonSuggestions,
    getMergeSuggestions: faceIndexer.getMergeSuggestions,
    getMatchEvidence: faceIndexer.getMatchEvidence,
    getMixedGroups: faceIndexer.getMixedGroups,
    getSeenTogether: faceIndexer.getSeenTogether,
    getSplitSuggestions: faceIndexer.getSplitSuggestions,
    keepFaces: faceIndexer.keepFaces,
    splitPerson: faceIndexer.splitPerson,
    dismissDuplicatePersonSuggestion: faceIndexer.dismissDuplicatePersonSuggestion,
    renamePerson: faceIndexer.renamePerson,
    createPerson: faceIndexer.createPerson,
    linkPersonMedia: faceIndexer.linkPersonMedia,
    linkAccountMedia: faceIndexer.linkAccountMedia,
    unlinkPersonMedia: faceIndexer.unlinkPersonMedia,
    mergePerson: faceIndexer.mergePerson,
    deletePerson: faceIndexer.deletePerson,
    getPersonWithFaces: faceIndexer.getPersonWithFaces,
    resolvePersonPath: faceIndexer.resolvePersonPath,
    rejectFace: faceIndexer.rejectFace,
    reassignFace: faceIndexer.reassignFace,
    unpinFace: faceIndexer.unpinFace,
    setFaceCover: faceIndexer.setFaceCover,
    deleteMediaFile: faceIndexer.deleteMediaFile,
    deleteMediaFiles: faceIndexer.deleteMediaFiles,
    linkPersonJid: faceIndexer.linkPersonJid,
    getFavorites: faceIndexer.getFavorites,
    toggleFavorite: faceIndexer.toggleFavorite,
    isFavorite: faceIndexer.isFavorite,
    getFavoriteMedia: faceIndexer.getFavoriteMedia,
    toggleFavoritePerson: faceIndexer.toggleFavoritePerson,
    getSavedCollections: faceIndexer.getSavedCollections,
    saveCollection: faceIndexer.saveCollection,
    updateSavedCollection: faceIndexer.updateSavedCollection,
    deleteSavedCollection: faceIndexer.deleteSavedCollection,
    momentAlbums: sqliteStore.momentAlbums,
    watchPositions: sqliteStore.watchPositions,
    fileAlbums: sqliteStore.fileAlbums,
    pickPhotos: foregroundWork.track(pickPhotos),
    pickImportPhotos: photoImports.track(pickPhotos),
    trashPhotos,
    scoreImage,
    scanSimilarShots: foregroundWork.track(similarShots.scan),
    trackJob: libraryJobs.track,
    onInboxReviewed: () => {
      cachedSidebarCounts = null;
    },
    vaultConfigured: VAULT_CONFIGURED,
    vaultSessionSecret: VAULT_SESSION_SECRET,
    clipSearch: clipIndex ? smartSearch : undefined,
    clipStatus: clipIndex ? clipIndex.status : undefined,
    clipVectorFor: clipIndex ? clipIndex.vectorFor : undefined,
    clipSimilar: clipIndex ? clipIndex.similar : undefined,
    clipEmbedQuery: clipIndex ? clipIndex.embedQuery : undefined,
    ocrText: ocrIndex ? ocrIndex.textFor : undefined,
    ocrMatch: ocrIndex ? ocrIndex.matchFor : undefined,
    getOcrStatus: () => ocrStatus.status,
  };
}

const SIDEBAR_COUNTS_CACHE_MS = 15_000;
// Files added or removed outside Rollcall don't change the database, so
// unchanged counts are still refreshed this often.
const SIDEBAR_COUNTS_MAX_AGE_MS = 5 * 60_000;
let cachedSidebarCounts = null;

function getSidebarCounts() {
  // Counting scans the whole media directory and every open tab polls this, so
  // counts older than the cache time are reused until the database changes.
  // The token is read first: a write during the count makes the next one fresh.
  const token = sqliteStore.changeToken();
  if (cachedSidebarCounts) {
    const age = Date.now() - cachedSidebarCounts.countedAt;
    const unchanged = cachedSidebarCounts.token === token;
    if (age < (unchanged ? SIDEBAR_COUNTS_MAX_AGE_MS : SIDEBAR_COUNTS_CACHE_MS)) {
      return cachedSidebarCounts.value;
    }
  }
  // Counts are shared across sessions, so people built only from Vault
  // files are left out, like vaulted files in the inbox count below.
  const onlyVault = vaultStore.onlyVaultMedia();
  const persons = faceIndexer.getPersons();
  const vaultedPeople = new Set([
    ...vaultStore.listPeople().map(({ id }) => id),
    ...persons.filter((person) => onlyVault(person.mediaUrls)).map(({ id }) => id),
  ]);
  const unknownPersons = persons.filter(
    (person) => person.isUnidentified && !vaultedPeople.has(person.id),
  );
  const unknown = unknownPersons.length;
  const qualityReview = unknownPersons.filter((person) => !person.qualityReviewedAt).length;
  const duplicateSuggestions = (
    faceIndexer.getDuplicatePersonSuggestions({ hidden: vaultedPeople }).suggestions || []
  ).filter(
    ({ personA, personB }) => !vaultedPeople.has(personA.id) && !vaultedPeople.has(personB.id),
  );
  const files = [];
  fs.accessSync(ROLLCALL_MEDIA_DIR, fs.constants.R_OK);
  const scanComplete = listMediaDir(ROLLCALL_MEDIA_DIR, ROLLCALL_MEDIA_DIR, files);
  // Public aggregate covers only unvaulted Library media; never reveal Vault counts.
  const inbox = vaultStore
    .decorate(files)
    .filter(
      (file) => !file.vaultId && file.provenance?.arrivedAt > 0 && !file.inboxReviewedAt,
    ).length;
  const value = { unknown, review: qualityReview + duplicateSuggestions.length, inbox };
  // An incomplete scan may have missed files, so its counts are not reused.
  cachedSidebarCounts = { value, countedAt: Date.now(), token: scanComplete ? token : null };
  return value;
}

// faceIndexer.buildIndex() catches its own errors internally (sidecar
// unreachable, detect/cluster failures) and resolves rather than rejecting —
// so treating a resolved call as "done, move on" silently drops the batch on
// any transient failure with nothing left to retry it. It reports the
// outcome in its return value instead, which is what this retries on.
//
// Deliberately NOT keyed off status.error: buildIndex() also sets that for a
// file it permanently wrote off (a corrupt image it will never be able to
// decode), which is a *successful* run — retrying it three times and logging
// "giving up" would be pure noise. Only outcome.retryable means retry.
async function drainIndexQueue() {
  draining = true;
  try {
    while (pendingIndexFiles.length) {
      if (faceIndexer.getStatus().running) {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        continue;
      }

      const batch = pendingIndexFiles;
      pendingIndexFiles = [];

      let lastError = null;
      let threw = false;
      let busy = false;
      for (let attempt = 1; attempt <= MAX_INDEX_BATCH_RETRIES; attempt++) {
        let outcome;
        try {
          outcome = await faceIndexer.buildIndex(batch);
        } catch (err) {
          lastError = err.message;
          threw = true;
          break; // unexpected throw, not the usual internal-catch path
        }

        // A scan started between the running check above and this
        // call. Nothing was attempted, so this must not burn a retry
        // — put the batch back and let the loop wait it out.
        if (outcome?.busy) {
          pendingIndexFiles.unshift(...batch);
          busy = true;
          lastError = null;
          break;
        }

        if (!outcome || (outcome.ok && !outcome.retryable)) {
          lastError = null;
          break;
        }
        lastError = outcome.error || 'transient detection failure';
        if (attempt < MAX_INDEX_BATCH_RETRIES) {
          logger.warn(
            `indexing ${batch.length} file(s) failed (${lastError}), ` +
              `retry ${attempt}/${MAX_INDEX_BATCH_RETRIES - 1} in ${INDEX_RETRY_DELAY_MS}ms`,
          );
          await new Promise((resolve) => setTimeout(resolve, INDEX_RETRY_DELAY_MS));
        }
      }
      if (busy) {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        continue;
      }
      if (!lastError) {
        deferredIndexQueue.resetBackoff();
        // Indexing has run Vault capture for these files, so auto-send may now go (RC-115).
        telegram?.autoSend.onIndexed(batch.map((file) => file.url));
      } else if (threw) {
        logger.error(`giving up on indexing ${batch.length} file(s): ${lastError}`);
      } else {
        logger.error(
          `indexing ${batch.length} file(s) still failing after ` +
            `${MAX_INDEX_BATCH_RETRIES} attempts: ${lastError}`,
        );
        deferredIndexQueue.defer(batch);
      }
    }
  } finally {
    draining = false;
  }
}

function createApp() {
  const express = require('express');
  const app = express();

  // Request logging middleware — logs method, URL, status, and response time.
  // Placed before JSON parsing so malformed requests are also logged.
  app.use((req, res, next) => {
    const start = process.hrtime.bigint();
    res.on('finish', () => {
      const duration = Number(process.hrtime.bigint() - start) / 1e6;
      logger.info(`${req.method} ${req.originalUrl} ${res.statusCode} ${duration}ms`);
    });
    next();
  });

  app.use(expressJson(express));
  app.use(
    createServerRoutes({
      routerFactory: () => express.Router(),
      auth: httpAuth,
      mediaDir: ROLLCALL_MEDIA_DIR,
      getSidebarCounts,
    }),
  );
  for (const mount of serverMounts(ROLLCALL_MEDIA_DIR)) {
    const handlers = [];
    if (mount.protected)
      handlers.push((req, res, next) => {
        const denied = authorizeRequest(httpAuth, requestHeaders(req), req.method, {
          csrf: mount.csrf !== false,
          vaultPath: mount.vault ? `${mount.prefix}${req.path}` : undefined,
        });
        if (denied) return sendResult(res, denied);
        next();
      });
    handlers.push(
      mount.kind === 'tiktok'
        ? createTiktokRoutes(tiktokRouteOptions())
        : mount.kind === 'telegram'
          ? createTelegramRoutes(telegramRouteOptions())
          : mount.kind === 'media'
            ? createFaceRoutes(faceRouteOptions())
            : express.static(mount.root),
    );
    app.use(mount.prefix, ...handlers);
  }
  app.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    logger.error(`request failed: ${error.stack || error.message}`);
    return sendResult(res, { status: 500, body: { error: 'internal server error' } });
  });

  return app;
}

module.exports = {
  createApp,
  faceRouteOptions,
  tiktokRouteOptions,
  telegramRouteOptions,
  getSidebarCounts,
  startBackgroundIndexing,
};

if (require.main === module) {
  if (typeof Bun !== 'undefined') {
    require('./bun-server').start();
  } else {
    if (!isLoopbackHost && !AUTH_TOKEN && !AUTH_CONFIGURED) {
      logger.error(
        `Refusing to bind to ${HOST} (non-loopback) without browser or token auth configured. ` +
          'Set INDEXER_AUTH_TOKEN or ROLLCALL_AUTH_PASSWORD_HASH plus ROLLCALL_SESSION_SECRET, or unset HOST to bind to 127.0.0.1 only.',
      );
      process.exit(1);
    }

    const app = createApp();
    startBackgroundIndexing();
    app.listen(PORT, HOST, () => {
      logger.info(`Rollcall standalone server listening on ${HOST}:${PORT}`);
      if (!AUTH_TOKEN && !AUTH_CONFIGURED) {
        logger.warn('No browser or token auth configured — routes are unauthenticated.');
      }
      if (!ROLLCALL_MEDIA_DIR) {
        logger.warn('ROLLCALL_MEDIA_DIR not set — face-indexing API and media files are disabled.');
      }
    });
  }
}
