'use strict';

// Resolves a TikTok share URL (via tiktokClient) and downloads the actual
// video/photo bytes into a media directory — unlike tiktokClient.js /
// tiktokRoutes.js's /resolve endpoint, which never touches disk, this is
// specifically for feeding the face-indexer's media library.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const tiktokClient = require('./tiktokClient');
const tiktokDirect = require('./tiktokDirect');
const { downloadToFile } = require('./resilientDownloader');
const mediaMeta = require('./mediaMeta');
const vaultStore = require('./vaultStore');

const WORK_DIR_PREFIX = '.rollcall-download-';

function newFilenameBase() {
  return `tiktok-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
}

/**
 * Persist whatever tiktokClient's resolver handed back (author, stats,
 * cover, post date, caption, ...) against this specific downloaded file, so
 * the media grid can show more than a bare filename. Cover/avatar images
 * are re-hosted locally (mediaMeta.downloadThumb) rather than storing
 * TikTok's CDN URLs directly — those are signed and expire in a matter of
 * hours, so storing the URL as-is would silently 403 later. Best-effort
 * throughout: a thumb-download failure just means no coverUrl/avatarUrl for
 * this file, never a failed download overall — the caller already has the
 * actual video/photo bytes safely on disk by the time this runs.
 */
async function downloadThumbs(resolved, base, { skipCover = false } = {}) {
  const [coverUrl, authorAvatarUrl] = await Promise.all([
    skipCover ? null : mediaMeta.downloadThumb(resolved.coverUrl, `${base}-cover.jpg`),
    mediaMeta.downloadThumb(resolved.authorAvatar, `${base}-avatar.jpg`),
  ]);
  return { coverUrl, authorAvatarUrl };
}

function persistMeta(file, resolved, sourceUrl, thumbs, importEvent) {
  const filename = file.storageName;
  // Membership may have changed while cover and avatar requests were running.
  vaultStore.captureAuthoredMedia(file, resolved.authorHandle, importEvent.sourceAccount);
  mediaMeta.recordImport(
    filename,
    {
      ...importEvent,
      method: 'download',
      sourceUrl,
      sourceAccount: resolved.authorHandle || importEvent.sourceAccount,
    },
    {
      sourceUrl,
      author: resolved.author || null,
      authorHandle: resolved.authorHandle || null,
      authorAvatarUrl: thumbs.authorAvatarUrl,
      coverUrl: thumbs.coverUrl,
      createdAt: resolved.createTime || null,
      description: resolved.description || null,
      duration: resolved.duration || null,
      // The sound the post uses (RC-75), when the resolver found one.
      ...(resolved.music ? { music: resolved.music } : {}),
      stats: {
        likes: numOrNull(resolved.likes),
        plays: numOrNull(resolved.plays ?? resolved.playCount),
        shares: numOrNull(resolved.shares),
        comments: numOrNull(resolved.comments),
        downloads: numOrNull(resolved.downloadCount),
        collects: numOrNull(resolved.collectCount),
      },
    },
  );
}

function numOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function moveIntoPlace(source, dest) {
  fs.renameSync(source, dest);
  return { size: fs.statSync(dest).size };
}

async function downloadForAccount(
  candidates,
  mediaDir,
  filename,
  type,
  bytesPerSecond,
  onTransfer,
  ...handles
) {
  const dest = path.join(mediaDir, filename);
  const file = { storageName: filename, originalName: filename, type };
  // Register private downloads before the output path becomes visible to the media API.
  const itemId = vaultStore.captureAuthoredMedia(file, ...handles);
  try {
    // A direct extractor has already written the bytes into a sibling work directory.
    if (!candidates.localFile) onTransfer?.(dest);
    const downloaded = candidates.localFile
      ? moveIntoPlace(candidates.localFile, dest)
      : bytesPerSecond
        ? await downloadToFile(candidates, dest, { bytesPerSecond })
        : await downloadToFile(candidates, dest);
    const completed = { ...file, size: downloaded?.size };
    vaultStore.captureAuthoredMedia(completed, ...handles);
    return completed;
  } catch (error) {
    if (itemId && !fs.existsSync(dest)) vaultStore.removeItem(itemId);
    throw error;
  }
}

/**
 * Resolve `url` and download the resulting video (or photo-post images)
 * into `mediaDir`. Returns file descriptors in the same shape
 * lib/mediaScanner.js emits ({ url: '/media-files/...', type }) so callers
 * can feed the result straight into faceIndexer.buildIndex().
 */
async function downloadMedia(url, mediaDir, options = {}) {
  const importJobId = options.importJobId || crypto.randomUUID();

  // The @handle straight from the canonical URL is a more reliably-present default
  // person name than the "author" nickname field (which varies in shape
  // per strategy, isn't always populated, and can contain spaces/emoji).
  // Non-fatal: a share-link resolve failure here just means no handle
  // (and sourceUrl below falls back to the raw input url), faceIndexer
  // falls back to its usual "Person N" default.
  //
  // canonicalUrl is also what gets persisted as sourceUrl below — a raw
  // vt.tiktok.com/vm.tiktok.com short link (e.g. from the "paste a TikTok
  // link" UI) has no extractable video/photo id at all, so storing it
  // as-is used to make downloadProfilePosts()'s alreadyDownloadedIds
  // dedup silently never recognize this file as already-downloaded —
  // confirmed live: re-running /download-profile or /download-favorites
  // against the same account would re-download it every time.
  let sourceHandle = null;
  let canonicalUrl = url;
  try {
    canonicalUrl = await tiktokClient.resolveShareUrl(url);
    sourceHandle = tiktokClient.extractHandle(canonicalUrl);
  } catch {
    // ignore — canonicalUrl stays the raw input url
  }

  const context = {
    bytesPerSecond: options.bytesPerSecond,
    onTransfer: options.onTransfer,
    mediaDir,
    sourceHandle,
    canonicalUrl,
    importJobId,
  };
  fs.mkdirSync(mediaDir, { recursive: true });
  // Dot-prefixed so the media scanner skips partial downloads; same filesystem so the
  // finished file can be renamed into place.
  const workDir = fs.mkdtempSync(path.join(mediaDir, WORK_DIR_PREFIX));
  if (options.scheduled) context.stageDir = workDir;
  try {
    options.onTransfer?.(path.join(workDir, 'video.mp4'));
    const direct = await tiktokDirect.resolvePost(canonicalUrl, options.quality, {
      workDir,
      bytesPerSecond: options.bytesPerSecond,
    });
    // Only scheduled jobs stop on a rate limit; other downloads fall back to TikWM.
    const stopOnRateLimit = Boolean(options.scheduled);
    if (stopOnRateLimit && direct?.error === 'rate_limited') return direct;
    let directError = direct?.ok === false ? direct.error : null;
    if (direct?.ok) {
      const result = await saveResolved(direct, context, true);
      if (result.ok || (stopOnRateLimit && result.error === 'rate_limited')) return result;
      directError = result.error;
    }

    const resolveOptions = {
      ...(direct ? { preferTikwm: true } : {}),
      ...(stopOnRateLimit ? { stopOnRateLimit } : {}),
    };
    const resolved = Object.keys(resolveOptions).length
      ? await tiktokClient.resolveVideo(url, options.quality, resolveOptions)
      : await tiktokClient.resolveVideo(url, options.quality);
    if (resolved.error === 'rate_limited') return resolved;
    if (!resolved.ok) {
      return {
        ok: false,
        error: directError || resolved.error,
        ...(directError ? { fallbackError: resolved.error } : {}),
      };
    }
    return await saveResolved(resolved, context);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

async function saveResolved(
  resolved,
  { mediaDir, sourceHandle, canonicalUrl, importJobId, bytesPerSecond, stageDir, onTransfer },
  enrich,
) {
  fs.mkdirSync(mediaDir, { recursive: true });
  const base = newFilenameBase();

  if (resolved.isPhotoPost && resolved.images?.length) {
    const files = [];
    // A single published image marks the whole post as known. Stage scheduled
    // albums first so a failed transfer can retry without losing later images.
    if (stageDir) {
      for (const [i, url] of resolved.images.entries()) {
        try {
          await downloadToFile([{ url }], path.join(stageDir, String(i)), { bytesPerSecond });
        } catch (err) {
          if (err.response?.status === 429)
            return { ok: false, error: 'rate_limited', retryAfter: err.retryAfter };
          return { ok: false, error: 'download_failed' };
        }
      }
    }
    // One shared avatar for the whole post, not one per image — avoids
    // downloading it N times over for an N-image post. No cover
    // download at all here: photo-post images don't get a coverUrl in
    // mediaMeta below (the image already IS the visual — a "cover" is
    // a video-thumbnail concept), so fetching one would just be a
    // wasted request for bytes nothing ever references.
    const thumbs = await downloadThumbs(resolved, base, { skipCover: true });
    for (let i = 0; i < resolved.images.length; i++) {
      const filename = `${base}-${i + 1}.jpg`;
      try {
        const file = await downloadForAccount(
          stageDir ? { localFile: path.join(stageDir, String(i)) } : [{ url: resolved.images[i] }],
          mediaDir,
          filename,
          'image',
          bytesPerSecond,
          onTransfer,
          resolved.authorHandle,
          sourceHandle,
        );
        files.push({
          url: `/media-files/${encodeURIComponent(filename)}`,
          type: 'image',
          sourceHandle,
        });
        persistMeta(
          file,
          resolved,
          canonicalUrl,
          {
            coverUrl: null,
            authorAvatarUrl: thumbs.authorAvatarUrl,
          },
          { importJobId, arrivedAt: Math.floor(Date.now() / 1000), sourceAccount: sourceHandle },
        );
      } catch (err) {
        if (stageDir && err.response?.status === 429)
          return { ok: files.length > 0, files, error: 'rate_limited', retryAfter: err.retryAfter };
        // skip this one image, keep the rest of the post
      }
    }
    if (!files.length) return { ok: false, error: 'download_failed' };
    return { ok: true, files };
  }

  let candidates = resolved.localFile
    ? { localFile: resolved.localFile }
    : resolved.videoCandidates?.length
      ? resolved.videoCandidates
      : resolved.videoUrl
        ? [{ url: resolved.videoUrl }]
        : [];
  if (!resolved.localFile && !candidates.length) return { ok: false, error: 'no_video_url' };

  const filename = `${base}.mp4`;
  let file, thumbs, arrivedAt, throttle;
  async function prepareMetadata() {
    if (
      enrich &&
      (!resolved.music ||
        resolved.likes == null ||
        resolved.plays == null ||
        resolved.shares == null ||
        resolved.comments == null)
    ) {
      const metadata = await tiktokClient.resolveVideo(canonicalUrl, undefined, {
        metadataOnly: true,
        ...(stageDir ? { stopOnRateLimit: true } : {}),
      });
      if (metadata.error === 'rate_limited')
        throttle = { error: metadata.error, retryAfter: metadata.retryAfter };
      if (metadata.ok) {
        resolved.music ??= metadata.music;
        resolved.likes ??= metadata.likes;
        resolved.plays ??= metadata.plays ?? metadata.playCount;
        resolved.shares ??= metadata.shares;
        resolved.comments ??= metadata.comments;
        resolved.downloadCount ??= metadata.downloadCount;
        resolved.collectCount ??= metadata.collectCount;
        resolved.authorAvatar ??= metadata.authorAvatar;
      }
    }
    arrivedAt = Math.floor(Date.now() / 1000);
    thumbs = await downloadThumbs(resolved, base);
  }
  try {
    if (stageDir && !candidates.localFile) {
      const localFile = path.join(stageDir, 'fallback.mp4');
      await downloadToFile(candidates, localFile, { bytesPerSecond });
      candidates = { localFile };
    }
    if (stageDir) {
      // Keep scheduled videos hidden until the last network request completes.
      await prepareMetadata();
    }
    file = await downloadForAccount(
      candidates,
      mediaDir,
      filename,
      'video',
      bytesPerSecond,
      onTransfer,
      resolved.authorHandle,
      sourceHandle,
    );
  } catch (err) {
    if (stageDir && err.response?.status === 429)
      return { ok: false, error: 'rate_limited', retryAfter: err.retryAfter };
    return { ok: false, error: `download_failed: ${err.message}` };
  }

  if (!stageDir) await prepareMetadata();
  persistMeta(file, resolved, canonicalUrl, thumbs, {
    importJobId,
    arrivedAt,
    sourceAccount: sourceHandle,
  });

  return {
    ok: true,
    ...throttle,
    files: [{ url: `/media-files/${encodeURIComponent(filename)}`, type: 'video', sourceHandle }],
  };
}

/**
 * Re-resolves `sourceUrl` (the original share link, stored by persistMeta
 * above) and merges fresh stats/description back into relPath's mediaMeta
 * record — the counters TikTok returns keep moving after download, unlike
 * everything else persistMeta captures (post date, duration, media bytes),
 * which is why only those fields get touched here. Deliberately doesn't
 * re-download cover/avatar thumbs (same URL would just re-fetch the same
 * image at a cost, and a changed avatar isn't worth chasing on every run).
 * Never throws — a dead/private/deleted post is an expected outcome for a
 * library that accumulates over time, not a bug; the caller (a batch job)
 * needs to keep going past one failure regardless.
 */
async function refreshMeta(relPath, sourceUrl, quality) {
  // A failed refresh records when it was tried and nothing else, so
  // getRefreshCandidates moves on to other files next run. Without it, a
  // handful of deleted or private posts stayed first in line forever and
  // blocked every refresh behind them.
  const failed = (error) => {
    mediaMeta.setMediaMeta(relPath, { metaAttemptedAt: Math.floor(Date.now() / 1000) });
    return { ok: false, relPath, error };
  };
  let resolved;
  try {
    resolved = await tiktokClient.resolveVideo(sourceUrl, quality, { metadataOnly: true });
  } catch (err) {
    return failed(err.message);
  }
  if (!resolved.ok) return failed(resolved.error);

  mediaMeta.setMediaMeta(relPath, {
    author: resolved.author || null,
    authorHandle: resolved.authorHandle || null,
    description: resolved.description || null,
    stats: {
      likes: numOrNull(resolved.likes),
      plays: numOrNull(resolved.plays ?? resolved.playCount),
      shares: numOrNull(resolved.shares),
      comments: numOrNull(resolved.comments),
      downloads: numOrNull(resolved.downloadCount),
      collects: numOrNull(resolved.collectCount),
    },
    // Fills in the sound for files downloaded before it was kept (RC-75);
    // a resolver that returns none leaves a stored one alone.
    ...(resolved.music ? { music: resolved.music } : {}),
    metaFetchedAt: Math.floor(Date.now() / 1000),
  });
  return { ok: true, relPath };
}

// A restart mid-download skips downloadMedia's cleanup and leaves its work dir
// behind. Only this process downloads into mediaDir, so any found at startup are
// orphans. Nothing in them is resumable: a download always starts a fresh dir.
function removeOrphanWorkDirs(mediaDir) {
  let entries;
  try {
    entries = fs.readdirSync(mediaDir, { withFileTypes: true });
  } catch (err) {
    if (err.code === 'ENOENT') return 0;
    throw err;
  }
  let removed = 0;
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith(WORK_DIR_PREFIX)) continue;
    fs.rmSync(path.join(mediaDir, entry.name), { recursive: true, force: true });
    removed++;
  }
  return removed;
}

module.exports = {
  downloadMedia,
  refreshMeta,
  removeOrphanWorkDirs,
};
