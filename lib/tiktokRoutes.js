'use strict';

const {
  createProfileScheduler,
  scheduleAfterStartup,
  selectPosts,
  throttled,
} = require('./profileScheduler');
const { createDownloadHistory } = require('./downloadHistory');
const { measureTransfer } = require('./downloadSpeed');
const tiktokClient = require('./tiktokClient');
const tiktokScraper = require('./tiktokProfileScraper');
const tiktokDownload = require('./tiktokDownload');
const tiktokDirect = require('./tiktokDirect');
const mediaMeta = require('./mediaMeta');
const vaultStore = require('./vaultStore');
const config = require('./config');

// Paced, not parallel — resolveVideo() scrapes TikTok directly, and
// refreshing a whole library's worth of files back-to-back risks getting
// rate-limited or blocked. One request every REFRESH_DELAY_MS instead.
const REFRESH_DELAY_MS = 1500;
const REFRESH_DEFAULT_LIMIT = 15;
const REFRESH_MAX_LIMIT = 50;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// /download-profile imports up to this many recent posts, excluding known post IDs.
// On the tikwmapi.com listing path (no yt-dlp, or yt-dlp failed) getProfileWithPosts()
// walks that API's cursor to reach `limit`, each call its own billed unit against
// its metered quota, capped separately by TIKWM_MAX_PAGES in
// lib/tiktokProfileScraper.js. Own constants rather than reusing /refresh-meta's:
// that route paces free, unmetered per-video scrapes.
const DOWNLOAD_PROFILE_DEFAULT_LIMIT = 100;
const DOWNLOAD_PROFILE_MAX_LIMIT = 300;
// yt-dlp listing is unmetered, so whole-profile backfills can go deeper. The
// tikwmapi.com fallback still clamps itself to DOWNLOAD_PROFILE_MAX_LIMIT's
// value (TIKWM_LISTING_MAX_POSTS in lib/tiktokProfileScraper.js).
const DOWNLOAD_PROFILE_YTDLP_MAX_LIMIT = 1000;

function downloadProfileMaxLimit() {
  return config.TIKTOK_YTDLP_PATH ? DOWNLOAD_PROFILE_YTDLP_MAX_LIMIT : DOWNLOAD_PROFILE_MAX_LIMIT;
}

// /download-favorites' own default — much smaller than
// DOWNLOAD_PROFILE_DEFAULT_LIMIT above on purpose, see that route's own
// comment. Shares DOWNLOAD_PROFILE_MAX_LIMIT as its ceiling rather than
// inventing a separate one; nothing meaningfully different about the risk
// of a too-large request between the two routes.
const DOWNLOAD_FAVORITES_DEFAULT_LIMIT = 20;

// Following tab's "reload with a bigger count" pagination (see GET
// /following below) has no natural upper bound from the client — clamp so
// a malformed/huge ?count= doesn't get relayed straight through to
// tikwmapi.com as-is.
const FOLLOWING_MIN_COUNT = 1;
const FOLLOWING_MAX_COUNT = 500;

// Profile errors that mean the account itself is gone (deleted, banned or
// renamed), not a network or WAF hiccup. secUid_not_found is the vaguer
// one: the page loaded but had no identity in it. Requiring it twice in a
// row before /download-favorites unfavorites keeps one bad fetch from
// dropping a live account; a run that resolves the account resets the count.
const MISSING_ACCOUNT_ERRORS = new Set(['user_not_found', 'secUid_not_found']);
const MISSING_ACCOUNT_UNFAVORITE_AFTER = 2;
// Accounts die one at a time. When this many come back missing in the same
// run it is the scraper failing (a WAF or page change), not the accounts:
// on 2026-12-09 six live favorites all got secUid_not_found together. Such
// a run counts no misses and resets none, so two bad runs can't unfavorite
// live accounts. The cost: if this many really vanish on the same day,
// they stay favorited (and listed in `failed`) until someone unfavorites
// them by hand or a later run misses fewer of them.
const MISSING_ACCOUNT_MASS_FAILURE = 3;

function createMemoryMissingAccountStore() {
  const counts = new Map();
  return {
    get: (personId) => counts.get(personId) || 0,
    set: (personId, count) => counts.set(personId, count),
    clear: (personId) => counts.delete(personId),
  };
}

/**
 * TikTok routes: resolve a share URL to a playable (watermark-free) video
 * URL, look up a profile's public stats, batch-refresh stats/captions for
 * already-downloaded files, or (when `downloadDir` is given) download the
 * resolved video/photos server-side into that directory — /resolve,
 * /refresh-meta and /profile stay storage-free either way.
 *
 * @param {object} [options]
 * @param {object} [options.followingStore] - SQLite store for saved Following snapshots.
 * @param {string} [options.downloadDir] - directory /download saves into.
 *   Omit to disable /download (503s instead).
 * @param {(files: {url: string, type: string}[]) => void} [options.onDownloaded]
 *   - fire-and-forget hook called with the newly saved files, e.g. to kick
 *   off face-indexing. Errors inside it are the caller's problem, not ours.
 * @param {() => object[]} [options.getPersons] - faceIndexer.getPersons,
 *   injected the same way server.js wires it into faceRoutes.js. Powers
 *   GET /following's inLibrary cross-reference (person.sourceHandles) —
 *   omitted means that route falls back to the mediaMeta-only check below.
 * @param {object} [options.historyStore] - SQLite JSON store shared across restarts.
 * @param {object} [options.schedulerStore] - turns on scheduled backfills and
 *   monitors. Call the returned router's close() to stop the scheduler; build
 *   one router per store, since each router runs its own scheduler and lock.
 * @param {(req: object) => boolean} [options.canViewDownloads] - Vault policy for history, status and retries.
 * @param {typeof tiktokDownload.downloadMedia} [options.downloadMediaFn]
 *   - override for hosts that provide their own media transfer implementation.
 * @param {(personId: string) => void} [options.unfavoritePerson] - turns on
 *   /download-favorites' auto-unfavorite of accounts that are gone (see
 *   MISSING_ACCOUNT_ERRORS). Omitted means those accounts are only reported.
 * @param {{get: (personId: string) => number, set: (personId: string, count: number) => void,
 *   clear: (personId: string) => void}} [options.missingAccountStore] - how
 *   many runs in a row each favorite came back missing. Defaults to memory,
 *   which a restart resets; server.js passes a SQLite-backed one.
 */
function createTiktokRoutes({
  downloadDir,
  onDownloaded,
  profileRecovery,
  getPersons,
  schedulerStore,
  vaultLocked = () => false,
  schedule = scheduleAfterStartup,
  downloadMediaFn = tiktokDownload.downloadMedia,
  unfavoritePerson,
  historyStore,
  canViewDownloads = (req) => !vaultLocked(req),
  missingAccountStore = createMemoryMissingAccountStore(),
  followingStore,
  routerFactory = () => require('express').Router(),
} = {}) {
  const router = routerFactory();
  const history = createDownloadHistory(historyStore);

  router.post('/resolve', async (req, res) => {
    const rawUrl = req.body?.url;
    if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
      return res.status(400).json({ ok: false, error: 'url required' });
    }
    const url = rawUrl.trim();

    const quality = req.body?.quality === 'hd' ? 'hd' : undefined;
    const result = await tiktokClient.resolveVideo(url, quality);
    if (!result.ok) return res.status(502).json(result);
    res.json(result);
  });

  router.post('/download', async (req, res) => {
    if (!downloadDir) {
      return res
        .status(503)
        .json({ ok: false, error: 'download_disabled: ROLLCALL_MEDIA_DIR not set' });
    }
    const rawUrl = req.body?.url;
    if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
      return res.status(400).json({ ok: false, error: 'url required' });
    }
    const url = rawUrl.trim();
    const quality = req.body?.quality === 'hd' ? 'hd' : undefined;

    let result;
    try {
      result = await downloadMediaFn(url, downloadDir, { quality });
    } catch (err) {
      return res.status(500).json({ ok: false, error: `storage_error: ${err.message}` });
    }
    if (!result.ok) return res.status(502).json(result);
    if (onDownloaded) {
      try {
        onDownloaded(result.files);
      } catch {
        // indexing hook failures don't affect the download result
      }
    }
    res.json(result);
  });

  // Batch-refreshes stats/captions for previously-downloaded files —
  // meant to be hit periodically (external cron), not from the UI, so
  // it just runs to completion and reports what happened rather than
  // streaming progress. See lib/mediaMeta.js's getRefreshCandidates and
  // lib/tiktokDownload.js's refreshMeta for the actual logic.
  //
  // refreshInProgress guards against two overlapping runs (an overlapping
  // cron interval, or a manual hit landing mid-run) picking the same
  // oldest-metaFetchedAt candidates — getRefreshCandidates() doesn't
  // reserve what it returns, so without this a second run would re-fetch
  // the same files and double the request rate against TikTok, defeating
  // the whole point of REFRESH_DELAY_MS.
  let refreshInProgress = false;
  router.post('/refresh-meta', async (req, res) => {
    if (refreshInProgress) {
      return res.status(409).json({ ok: false, error: 'refresh_already_in_progress' });
    }
    refreshInProgress = true;
    try {
      const parsedLimit = Number.parseInt(req.body?.limit, 10);
      const limit = Math.min(
        REFRESH_MAX_LIMIT,
        Math.max(1, Number.isNaN(parsedLimit) ? REFRESH_DEFAULT_LIMIT : parsedLimit),
      );
      const candidates = mediaMeta.getRefreshCandidates(limit);
      const results = [];
      for (let i = 0; i < candidates.length; i++) {
        const { relPath, sourceUrl } = candidates[i];
        results.push(await tiktokDownload.refreshMeta(relPath, sourceUrl));
        if (i < candidates.length - 1) await sleep(REFRESH_DELAY_MS);
      }
      res.json({
        ok: true,
        processed: results.length,
        refreshed: results.filter((r) => r.ok).length,
        failed: results.filter((r) => !r.ok),
      });
    } finally {
      refreshInProgress = false;
    }
  });

  // Shared by POST /download-profile (one username, user-triggered) and
  // POST /download-favorites (every favorited person with a known handle,
  // cron-triggered) below — "download this whole account's recent posts",
  // up to `limit` (getProfileWithPosts() lists them with yt-dlp when
  // configured, otherwise walks tikwmapi.com's cursor to reach it, bounded by
  // its own page-count safety net — see the comment on the constants above).
  // Already-downloaded posts are skipped
  // by checking every stored sourceUrl — cheap since mediaMeta's whole
  // file is already loaded into memory — so re-running this against the
  // same handle later only fetches whatever's new. A post whose video id
  // is on mediaMeta.js's excluded list (a permanent tombstone left behind
  // by deleting a file — see deleteMediaMeta) is skipped the same way,
  // so a deliberate delete stays deleted instead of coming back on the
  // next run. Never throws: every
  // failure mode (unknown user, scrape error, a single video's download
  // failing) comes back as `{ok: false, ...}` or inside `failed`, so a
  // caller looping over several usernames (download-favorites) can just
  // keep going to the next one.
  async function downloadProfilePosts(
    rawUsername,
    { limit, quality, importJobId, run, profile, items, job, checkpoint },
  ) {
    const existing = job && history.find(job.id);
    if (existing) history.restart(existing, history.retries(existing));
    const batch =
      run ||
      existing ||
      history.begin(job?.trigger || 'manual', [rawUsername], limit, quality, importJobId);
    const current = profile || batch.profiles[0];
    try {
      history.startProfile(batch, current);
      const result = items?.length
        ? await downloadItems(batch, current, items)
        : await listAndDownload(rawUsername, {
            limit,
            run: batch,
            profile: current,
            job,
            checkpoint,
          });
      history.complete(batch, current, result.ok ? null : result.error);
      return result;
    } finally {
      if (!run) history.finish(batch);
    }
  }

  async function listAndDownload(rawUsername, { limit, run, profile, job, checkpoint }) {
    // A rate limit hit earlier in this run must not cost more listing calls.
    if (!job?.pending && scheduler?.blocked) return { ok: false, error: 'rate_limited' };
    const profileResult = job?.pending
      ? { ok: true, videos: job.pending }
      : await tiktokScraper.getProfileWithPosts(rawUsername.trim(), {
          count: limit,
          ...(job ? { strict: true } : {}),
        });
    if (!profileResult.ok || profileResult.errors?.posts) {
      scheduler?.backoff({
        error: profileResult.errors?.posts || profileResult.error,
        retryAfter: profileResult.retryAfter,
      });
    }
    if (!profileResult.ok) {
      return {
        ok: false,
        error:
          profileResult.error ||
          profileResult.errors?.posts ||
          profileResult.errors?.profile ||
          'profile_and_posts_fetch_failed',
      };
    }

    // getProfileWithPosts's `ok` is profile.ok || posts.ok on both the
    // yt-dlp and tikwmapi.com paths (see tiktokProfileScraper.js) — so a broken posts fetch with a
    // working profile fetch still comes back ok:true, videos:[].
    // Without this check that reads as "this account has zero posts"
    // instead of "the scrape failed", silently reporting downloaded:0
    // instead of an error.
    if (profileResult.errors?.posts) {
      return { ok: false, error: profileResult.errors.posts };
    }

    // profile.uniqueId is TikTok's canonical handle (case/format as
    // TikTok has it) — prefer it over whatever the caller passed in for
    // building share URLs below, falling back only if the profile fetch
    // didn't come back with one.
    const username = profileResult.profile?.uniqueId || profile.username;
    // tikwmapi.com doesn't strictly honor a low `count` per page — a
    // `count: 1` request can still come back with several videos (see
    // fetchPostsViaTikwmApi's docstring, confirmed live) — so a page can
    // overshoot `limit` even though fetchAllPostsViaTikwmApi() already
    // stops paging once it's met, unless re-sliced here.
    let videos = (profileResult.videos || []).slice(0, limit);
    if (job && !job.pending) {
      videos = selectPosts(videos, job);
      job.pending = videos;
      job.total = videos.length;
      checkpoint();
    }
    profile.username = username.replace(/^@/, '');
    if (job && profile.items.length) {
      const byId = new Map(profile.items.map((item) => [item.videoId, item]));
      return downloadItems(
        run,
        profile,
        videos.map((video) => byId.get(video.id)),
        videos,
        job,
        checkpoint,
      );
    }
    history.queue(run, profile, videos);
    const result = await downloadItems(run, profile, profile.items, videos, job, checkpoint);
    // Profile recovery compares a later replacement handle against this account ID.
    const secUid = profileResult.profile?.secUid;
    return secUid ? { ...result, secUid } : result;
  }

  async function downloadItems(run, profile, items, videos, job, checkpoint) {
    const { quality, importJobId } = run;
    const username = profile.username;
    // Keyed by video id, not the raw sourceUrl string — a stored
    // sourceUrl can be a short link, use an old handle from before a
    // rename, or otherwise not string-match the canonical URL built
    // below even though it's the same video (see extractVideoId).
    const alreadyDownloadedIds = new Set(
      Object.values(mediaMeta.getAllMediaMeta())
        .map((meta) => tiktokClient.extractVideoId(meta.sourceUrl))
        .filter(Boolean),
    );
    // Deleting a file excludes its video id permanently (see
    // mediaMeta.js's deleteMediaMeta) — without checking this too,
    // "delete" would only ever be temporary: the very next
    // /download-profile or /download-favorites run re-downloads
    // whatever's still in the account's recent-posts window, since
    // alreadyDownloadedIds above has nothing left to recognize it by
    // once its mediaMeta entry is gone.
    const excludedIds = new Set(mediaMeta.getExcludedVideoIds());

    const { concurrency, kib } = scheduler?.limits ?? { concurrency: 1, kib: 0 };
    const bytesPerSecond = Math.floor((kib * 1024) / concurrency);
    const results = [];
    downloadProgress = {
      running: true,
      username,
      importJobId,
      total: items.length,
      done: 0,
      downloaded: 0,
      skipped: 0,
      failed: 0,
    };
    let cursor = 0;
    async function worker() {
      while (cursor < items.length) {
        if (job && (job.status !== 'running' || scheduler.yielding)) return;
        if (scheduler?.blocked) {
          if (!job) results.push({ ok: false, error: 'rate_limited' });
          return;
        }
        const i = cursor++;
        const item = items[i];
        const videoId = item.videoId;
        const shareUrl =
          videos?.[i]?.url || `https://www.tiktok.com/@${username}/${item.type}/${videoId}`;
        let result;
        // A retry can wait behind other transfers while the Library changes.
        if (!videos && i > 0) {
          for (const meta of Object.values(mediaMeta.getAllMediaMeta()))
            alreadyDownloadedIds.add(tiktokClient.extractVideoId(meta.sourceUrl));
          for (const id of mediaMeta.getExcludedVideoIds()) excludedIds.add(id);
        }
        if (job && mediaMeta.isVideoIdExcluded(videoId)) excludedIds.add(videoId);
        if (alreadyDownloadedIds.has(videoId) || excludedIds.has(videoId)) {
          result = {
            ok: true,
            skipped: true,
            ...(excludedIds.has(videoId) ? { excluded: true } : {}),
          };
        } else {
          alreadyDownloadedIds.add(videoId);
          history.update(run, item, 'running');
          const meter = measureTransfer(downloadProgress);
          try {
            result = await downloadMediaFn(shareUrl, downloadDir, {
              quality,
              importJobId,
              onTransfer: meter.watch,
              ...(job ? { scheduled: true } : {}),
              ...(bytesPerSecond ? { bytesPerSecond } : {}),
            });
          } catch (err) {
            result = { ok: false, error: `storage_error: ${err.message}` };
          } finally {
            meter.stop();
          }
        }
        if (result.skipped)
          history.update(run, item, 'skipped', null, result.excluded ? 'excluded' : 'duplicate');
        else history.update(run, item, result.ok ? 'downloaded' : 'failed', result.error);
        results.push({ ...result, url: shareUrl });
        downloadProgress.done++;
        if (result.skipped) downloadProgress.skipped++;
        else if (result.ok) downloadProgress.downloaded++;
        else downloadProgress.failed++;
        checkpoint?.(videoId, result);
        if (throttled(result)) scheduler?.backoff(result);
        if (result.ok && !result.skipped && onDownloaded) {
          try {
            onDownloaded(result.files);
          } catch {
            // indexing hook failures don't affect the download result
          }
        }
        if (
          !result.skipped &&
          cursor < items.length &&
          !scheduler?.blocked &&
          !(job && scheduler.yielding)
        )
          await sleep(REFRESH_DELAY_MS);
      }
    }
    // Keep the shared lock until all in-flight writes settle, even on a storage failure.
    const workers = await Promise.allSettled(Array.from({ length: concurrency }, worker));
    const failure = workers.find((w) => w.status === 'rejected');
    if (failure) throw failure.reason;
    for (const item of items.slice(cursor)) history.update(run, item, 'interrupted');
    downloadProgress = null; // done — GET /download-profile/status goes back to reporting idle

    return {
      ok: true,
      username,
      importJobId,
      processed: results.length,
      downloaded: results.filter((r) => r.ok && !r.skipped).length,
      skipped: results.filter((r) => r.skipped).length,
      failed: results.filter((r) => !r.ok),
    };
  }

  // Same block-until-done/single-run-at-a-time shape as /refresh-meta —
  // shared by /download-profile and /download-favorites below so a
  // manual click and a cron tick can never run concurrently against
  // tikwm's metered quota.
  let downloadInProgress = false;
  // Counts /download-favorites requests in flight. Recovery actions only conflict with
  // that run, which records their evidence. Their lookup is a page scrape, not tikwm, so
  // other downloads holding downloadInProgress don't block them.
  let favoritesRequests = 0;
  profileRecovery?.mount(router, tiktokScraper, missingAccountStore, () => favoritesRequests > 0, {
    // Recovery lookups scrape TikTok, so they wait out the scheduler's rate-limit block.
    blocked: () => Boolean(scheduler?.blocked),
    relinked: (from, to) => scheduler?.relinkMonitor(from, to),
  });
  // Polled by the People/Library UI (GET /download-profile/status,
  // below) while POST /download-profile is in flight — the request
  // itself still blocks until every video's been attempted (that part
  // hasn't changed), but this at least lets the client show real
  // counts instead of a static "Downloading…" for however long that
  // takes. Set/updated by downloadProfilePosts() itself so it also
  // covers /download-favorites' cron-triggered calls, not just this
  // route — there's no per-request job id, so a concurrent cron run and
  // a manual click would show one shared progress figure; downloadInProgress
  // above already prevents that overlap from actually happening.
  let downloadProgress = null;

  // The scheduled job holding downloadInProgress, if any.
  let scheduledTask = null;
  // Manual and cron downloads never wait behind a backfill that can take
  // hours: they ask the scheduled job to stop between posts, wait for its
  // in-flight transfers, then take the lock. Another manual or cron download
  // still gets download_already_in_progress, as before. The rate limit is
  // checked again after the wait because those in-flight posts can hit one.
  // Returns null once the lock is held, otherwise the error to report.
  async function claimDownloadLock() {
    if (scheduledTask) {
      scheduler.yieldActive();
      await scheduledTask;
    }
    if (scheduler?.blocked) return 'rate_limited';
    if (downloadInProgress) return 'download_already_in_progress';
    downloadInProgress = true;
    return null;
  }
  const lockStatus = (error) => (error === 'rate_limited' ? 429 : 409);

  function release(run) {
    downloadInProgress = false;
    downloadProgress = null;
    if (run) history.finish(run);
  }

  const scheduler =
    downloadDir && schedulerStore
      ? createProfileScheduler({
          store: schedulerStore,
          maxLimit: downloadProfileMaxLimit(),
        })
      : null;
  const stopScheduler =
    scheduler &&
    schedule(() =>
      scheduler
        .tick((job, checkpoint) => {
          if (downloadInProgress) return null;
          downloadInProgress = true;
          scheduledTask = downloadProfilePosts(job.username, {
            limit: job.limit,
            importJobId: job.id,
            job,
            checkpoint,
          })
            .then((result) =>
              result.ok ? result.failed.find(throttled) || result.failed[0] : result,
            )
            .catch(() => ({ error: 'profile_execution_failed' }))
            .finally(() => {
              downloadInProgress = false;
              downloadProgress = null;
              scheduledTask = null;
            });
          return scheduledTask;
        })
        .catch(() => console.error('Profile scheduler checkpoint failed')),
    );

  function monitor(req, res) {
    if (!canViewDownloads(req))
      return res.status(403).json({ error: 'Unlock Vault to manage downloads' });
    if (!scheduler) return res.status(503).json({ error: 'Profile scheduler disabled' });
    if (scheduler.storageFailed)
      return res.status(503).json({ error: 'Scheduler storage unavailable' });
    if (req.method === 'POST') {
      try {
        scheduler.command(req.body || {});
      } catch (err) {
        return res.status(scheduler.storageFailed ? 503 : 400).json({ error: err.message });
      }
    }
    res.json(scheduler.view());
  }
  router.get('/download-monitor', monitor);
  router.post('/download-monitor', monitor);

  router.post('/download-profile', async (req, res) => {
    if (!downloadDir) {
      return res
        .status(503)
        .json({ ok: false, error: 'download_disabled: ROLLCALL_MEDIA_DIR not set' });
    }
    const rawUsername = req.body?.username;
    if (typeof rawUsername !== 'string' || !rawUsername.trim()) {
      return res.status(400).json({ ok: false, error: 'username required' });
    }
    if (scheduler?.blocked) return res.status(429).json({ ok: false, error: 'rate_limited' });
    const lockError = await claimDownloadLock();
    if (lockError) return res.status(lockStatus(lockError)).json({ ok: false, error: lockError });
    try {
      const parsedLimit = Number.parseInt(req.body?.limit, 10);
      const limit = Math.min(
        downloadProfileMaxLimit(),
        Math.max(1, Number.isNaN(parsedLimit) ? DOWNLOAD_PROFILE_DEFAULT_LIMIT : parsedLimit),
      );
      const quality = req.body?.quality === 'hd' ? 'hd' : undefined;

      const result = await downloadProfilePosts(rawUsername, { limit, quality });
      if (!result.ok) {
        const status = result.error === 'user_not_found' ? 404 : 502;
        return res.status(status).json(result);
      }
      res.json(result);
    } finally {
      release();
    }
  });

  // Polled by the client while POST /download-profile (or a
  // /download-favorites cron tick) is in flight — see downloadProgress
  // above for why this is one shared figure, not per-request.
  router.get('/download-profile/status', (req, res) => {
    if (!canViewDownloads(req))
      return res.status(403).json({ error: 'Unlock Vault to see downloads' });
    res.json(downloadProgress || { running: false });
  });

  // Keep the compact recent-runs contract for Add media and Maintenance.
  router.get('/download-history', (req, res) => {
    if (!canViewDownloads(req)) return res.status(403).json({ error: 'Unlock Vault first' });
    res.json({ runs: history.recent() });
  });

  router.get('/downloads', (req, res) => {
    if (!canViewDownloads(req)) return res.status(403).json({ error: 'Unlock Vault first' });
    if (Object.values(req.query).some((value) => typeof value !== 'string'))
      return res.status(400).json({ error: 'Invalid filter' });
    res.json({
      ...history.workspace(req.query),
      progress: downloadProgress,
      running: downloadInProgress,
    });
  });

  router.post('/downloads/retry', async (req, res) => {
    if (!canViewDownloads(req)) return res.status(403).json({ error: 'Unlock Vault first' });
    if (!downloadDir) return res.status(503).json({ error: 'download_disabled' });
    if (downloadInProgress && !scheduledTask)
      return res.status(409).json({ error: 'download_already_in_progress' });
    if (scheduler?.blocked) return res.status(429).json({ error: 'rate_limited' });
    const { run: runId, id } = req.body || {};
    if (typeof runId !== 'string' || (id !== undefined && (typeof id !== 'string' || !id))) {
      return res.status(400).json({ error: 'Invalid retry' });
    }
    if (scheduler?.view().jobs.some((job) => job.id === runId))
      return res.status(409).json({ error: 'Resume this job in the monitor' });
    const run = history.find(runId);
    const rows = run && history.retries(run, id);
    if (!rows?.length) return res.status(404).json({ error: 'No matching failures' });
    const lockError = await claimDownloadLock();
    if (lockError) return res.status(lockStatus(lockError)).json({ error: lockError });
    try {
      history.restart(run, rows);
      for (const [index, { profile, items }] of rows.entries()) {
        if (index) await sleep(REFRESH_DELAY_MS);
        await downloadProfilePosts(profile.username, { limit: run.limit, run, profile, items });
      }
      res.json({ ok: true, importJobId: run.importJobId });
    } finally {
      release(run);
    }
  });

  // Cron-triggered incremental backfill for every favorited person with a
  // known handle (getPersons()'s sourceHandles[0] — see faceIndexer.js's
  // handle-first identity work) — meant to be hit periodically (same
  // "external cron over HTTP" convention as /refresh-meta, see its own
  // docstring), not from the UI. A favorited person with no known handle
  // (handle-less, or a merged-away identityHandle gap — see the memory
  // note on mergePerson) is silently skipped: nothing to download-profile
  // against. Small DOWNLOAD_FAVORITES_DEFAULT_LIMIT on purpose — this is
  // "did they post anything new since last time", not the one-time full
  // backfill /download-profile's own default targets, and every video
  // already downloaded gets skipped for free, so a small limit is both
  // cheaper on tikwm's metered quota and sufficient for routine use.
  const downloadFavorites = async (req, res) => {
    if (!downloadDir) {
      return res
        .status(503)
        .json({ ok: false, error: 'download_disabled: ROLLCALL_MEDIA_DIR not set' });
    }
    if (typeof getPersons !== 'function') {
      return res
        .status(503)
        .json({ ok: false, error: 'favorites_download_disabled: getPersons not wired' });
    }
    if (scheduler?.blocked) return res.status(429).json({ ok: false, error: 'rate_limited' });
    const lockError = await claimDownloadLock();
    if (lockError) return res.status(lockStatus(lockError)).json({ ok: false, error: lockError });
    let run;
    try {
      const parsedLimit = Number.parseInt(req.body?.limit, 10);
      const limit = Math.min(
        downloadProfileMaxLimit(),
        Math.max(1, Number.isNaN(parsedLimit) ? DOWNLOAD_FAVORITES_DEFAULT_LIMIT : parsedLimit),
      );
      const quality = req.body?.quality === 'hd' ? 'hd' : undefined;

      const favorites = (profileRecovery?.monitoring(getPersons()) ?? getPersons()).filter(
        (p) => p.favorite && p.sourceHandles?.[0],
      );
      const checkedAt = [];
      const results = [];
      const unfavorited = [];
      run = history.begin(
        'favorites',
        favorites.map((p) => p.sourceHandles[0]),
        limit,
        quality,
      );
      for (let i = 0; i < favorites.length; i++) {
        const person = favorites[i];
        run.profiles[i].name = person.name;
        const result = await downloadProfilePosts(person.sourceHandles[0], {
          run,
          profile: run.profiles[i],
          limit,
        });
        checkedAt.push(new Date().toISOString());
        results.push({ personId: person.id, name: person.name, ...result });
        if (i < favorites.length - 1 && !scheduler?.blocked) await sleep(REFRESH_DELAY_MS);
      }
      const missingAccountsIgnored =
        results.filter((r) => !r.ok && MISSING_ACCOUNT_ERRORS.has(r.error)).length >=
        MISSING_ACCOUNT_MASS_FAILURE;
      if (unfavoritePerson) {
        favorites.forEach((person, i) => {
          const track = () =>
            trackMissingAccount(person, results[i], unfavorited, missingAccountsIgnored);
          if (!profileRecovery) return track();
          profileRecovery.record(
            person,
            results[i],
            checkedAt[i],
            missingAccountsIgnored,
            track,
            MISSING_ACCOUNT_ERRORS.has(results[i].error),
          );
        });
      }

      const failedResults = results.filter((r) => !r.ok);
      res.json({
        ok: true,
        checked: results.length,
        downloaded: results.reduce((sum, r) => sum + (r.downloaded || 0), 0),
        skipped: results.reduce((sum, r) => sum + (r.skipped || 0), 0),
        failed: failedResults,
        unfavorited,
        missingAccountsIgnored,
        results,
      });
    } finally {
      release(run);
    }
  };
  router.post('/download-favorites', async (req, res) => {
    favoritesRequests++;
    try {
      await downloadFavorites(req, res);
    } finally {
      favoritesRequests--;
    }
  });

  // Other errors (network, WAF, quota) leave the count alone: they say
  // nothing about whether the account exists.
  function trackMissingAccount(person, result, unfavorited, ignoreMisses) {
    if (result.ok) {
      missingAccountStore.clear(person.id);
      return 0;
    }
    if (ignoreMisses || !MISSING_ACCOUNT_ERRORS.has(result.error))
      return missingAccountStore.get(person.id);
    const misses = missingAccountStore.get(person.id) + 1;
    if (misses < MISSING_ACCOUNT_UNFAVORITE_AFTER) {
      missingAccountStore.set(person.id, misses);
      return misses;
    }
    unfavoritePerson(person.id);
    missingAccountStore.clear(person.id);
    unfavorited.push({ personId: person.id, name: person.name, error: result.error });
    return misses;
  }

  router.get('/profile/:username', async (req, res) => {
    const result = await tiktokScraper.getProfileWithPosts(req.params.username);
    if (!result.ok) {
      const status = result.error === 'user_not_found' ? 404 : 502;
      return res.status(status).json(result);
    }
    res.json(result);
  });

  // Lightweight profile summary (avatar, bio, follower/following/heart/
  // video counts) — the person page's "TikTok profile" card uses this
  // instead of GET /profile/:username above. That route's stats come from
  // getProfileWithPosts(), which folds in fetchProfile()/fetchPosts()
  // (TikTok's internal mobile API — KNOWN BROKEN as of 2026-09, see
  // tiktokProfileScraper.js) and reports ok:false whenever both of those
  // fail, even though the page-scrape itself (resolveUsername, aliased as
  // getProfile) succeeded and already carries equivalent stats via its own
  // buildResult()/extractStats(). Calling getProfile() directly here skips
  // the two dead endpoints entirely instead of surfacing a 502 for data
  // that was available all along.
  router.get('/profile-summary/:username', async (req, res) => {
    const result = await tiktokScraper.getProfile(req.params.username);
    if (!result.ok) {
      const status = result.error === 'user_not_found' ? 404 : 502;
      return res.status(status).json(result);
    }
    res.json(result);
  });

  const following =
    followingStore && require('./followingHistory').createFollowingHistory(followingStore);
  // The local export is scoped to the configured account. The legacy
  // provider remains available for other handles or when no export is configured.
  //
  // Legacy provider: no ?cursor= — tikwmapi.com's cursor param is confirmed a
  // no-op, so "Load more" instead means "refetch with a bigger ?count=". That
  // API is billed per call, not per item, so it costs the same one quota unit
  // either way — see fetchFollowingViaTikwmApi's docstring for its quirks.
  router.get('/following', async (req, res) => {
    // req.query.username is an array when the query string repeats the
    // key (?username=a&username=b) — .trim() on that throws, same
    // failure mode faceRoutes.js's GET /media guards against for
    // ?search=/?tag=. Falls back to config's default the same as a
    // missing username would, rather than 500ing.
    const rawUsername = typeof req.query.username === 'string' ? req.query.username : '';
    const username = (rawUsername || config.TIKWM_FOLLOWING_USERNAME || '').trim();
    if (!username) {
      return res.status(400).json({ ok: false, error: 'username required' });
    }
    const parsedCount = Number.parseInt(req.query.count, 10);
    const count = Number.isNaN(parsedCount)
      ? undefined
      : Math.min(FOLLOWING_MAX_COUNT, Math.max(FOLLOWING_MIN_COUNT, parsedCount));
    const exportCount = Number.isNaN(parsedCount)
      ? undefined
      : Math.max(FOLLOWING_MIN_COUNT, parsedCount);
    // Keep the original live, page-sized response for embedded and legacy callers.
    const snapshots = following && ['saved', 'refresh'].includes(req.query.mode);
    const saved = snapshots && following.read(username);
    let result;
    if (saved && req.query.mode === 'saved') {
      result = { ...saved, cached: true };
    } else {
      const at = Date.now();
      const file = await tiktokDirect.readFollowingExport(
        username,
        snapshots ? Infinity : exportCount,
      );
      // The list uses the same paid tikwmapi key as scheduled downloads, so it
      // waits out their rate-limit block and serves the saved copy meanwhile.
      if (!file && snapshots && scheduler?.blocked)
        result = saved
          ? { ...saved, cached: true, refreshFailed: true, rateLimited: true }
          : { ok: false, error: 'rate_limited' };
      else result = file || (await tiktokScraper.fetchFollowingViaTikwmApi(username, { count }));
      if (snapshots && result.ok && !result.cached) {
        const snapshot = following.record(
          username,
          {
            ...result,
            source: file ? 'Export' : 'TikWM',
            count: count || 30,
            capped: !file && result.users.length >= FOLLOWING_MAX_COUNT,
          },
          at,
        );
        result = { ...snapshot, cached: snapshot.observedAt !== at };
      } else if (saved && result.ok === false) {
        result = { ...following.read(username), cached: true, refreshFailed: true };
      }
    }
    if (result.ok === false) {
      const status =
        result.error === 'rate_limited'
          ? 429
          : result.error === 'tikwm_api_key_not_configured' ||
              result.error?.startsWith('following_')
            ? 503
            : 502;
      return res.status(status).json(result);
    }

    // Cross-reference against the library. Prefer an actual Person
    // record (person.sourceHandles, persisted by faceIndexer.js's
    // rebuildPersons/reassignFace/mergePerson) — durable and gives the
    // Following tab a personId/name to link straight to; fall back to
    // "we've at least downloaded something from them" (mediaMeta's
    // authorHandle, stamped by tiktokDownload.js on every save) for
    // media that hasn't gone through a face-indexing rescan yet, or
    // when getPersons wasn't wired in (createTiktokRoutes({getPersons})).
    //
    // Lowercased on both sides for the lookup only (never on the
    // stored/displayed value) — TikTok handles are case-insensitive but
    // sourceHandle can carry whatever case a share URL happened to use
    // (tiktokClient.js's extractHandle), while tikwmapi.com's unique_id
    // is its own canonical case, so a same-account handle can otherwise
    // fail to match here on case alone.
    const personByHandle = new Map();
    const vaultedFiles = new Set(vaultStore.list().map(({ storageName }) => storageName));
    const libraryMeta = Object.entries(mediaMeta.getAllMediaMeta()).filter(
      ([rel]) => !vaultedFiles.has(rel),
    );
    if (getPersons) {
      const vaultedPeople = new Set(vaultStore.listPeople().map(({ id }) => id));
      const persons = getPersons().filter(({ id }) => !vaultedPeople.has(id));
      for (const person of persons) {
        for (const handle of person.sourceHandles || []) {
          const key = handle.toLowerCase();
          if (!personByHandle.has(key)) personByHandle.set(key, person);
        }
      }

      // Second pass: person.sourceHandles is only populated once a
      // rebuild actually re-clusters that person's faces (see
      // faceIndexer.js's rebuildPersons — a rescan that finds no new
      // faces skips it entirely), so a person indexed before this
      // field existed carries none until that happens. Bridge the
      // gap by owning the handle through media instead of the field:
      // mediaMeta's authorHandle is stamped at download time
      // regardless, so if any of a person's own mediaUrls has that
      // handle in mediaMeta, that's just as real a match.
      const personByMediaUrl = new Map();
      for (const person of persons) {
        for (const url of person.mediaUrls || []) personByMediaUrl.set(url, person);
      }
      for (const [relPath, meta] of libraryMeta) {
        if (!meta.authorHandle) continue;
        const key = meta.authorHandle.toLowerCase();
        if (personByHandle.has(key)) continue; // sourceHandles already resolved it
        const mediaUrl = `/media-files/${relPath.split('/').map(encodeURIComponent).join('/')}`;
        const person = personByMediaUrl.get(mediaUrl);
        if (person) personByHandle.set(key, person);
      }
    }
    const knownHandles = new Set(
      libraryMeta.map(([, meta]) => meta.authorHandle?.toLowerCase()).filter(Boolean),
    );
    const users = result.users.map((user) => {
      const handle = `@${user.uniqueId}`.toLowerCase();
      const person = personByHandle.get(handle);
      return {
        ...user,
        inLibrary: Boolean(person) || knownHandles.has(handle),
        personId: person?.id || null,
        ...(person?.slug ? { personSlug: person.slug } : {}),
        personName: person?.name || null,
      };
    });

    res.json({ ok: true, username, ...result, users });
  });

  router.close = () => {
    if (typeof stopScheduler === 'function') stopScheduler();
  };
  return router;
}

module.exports = {
  createTiktokRoutes,
};
