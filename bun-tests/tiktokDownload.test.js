import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';
import { createRequire } from 'node:module';
import process from 'node:process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
let mediaDir;
let dataDir;
let origEnv;
let tiktokClient;
let resilientDownloader;
let mediaMeta;
let downloadToFile;
let downloadMedia;
let refreshMeta;
let originalFunctions;

function clearTargetModules() {
  for (const modulePath of [
    '../lib/tiktokDownload',
    '../lib/vaultStore',
    '../lib/mediaMeta',
    '../lib/sqliteStore',
    '../lib/config',
  ]) {
    delete require.cache[require.resolve(modulePath)];
  }
}

beforeEach(() => {
  origEnv = { ...process.env };
  mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-download-'));
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-download-data-'));
  process.env.ROLLCALL_MEDIA_DIR = mediaDir;
  process.env.ROLLCALL_DATA_DIR = dataDir;
  clearTargetModules();

  tiktokClient = require('../lib/tiktokClient');
  resilientDownloader = require('../lib/resilientDownloader');
  mediaMeta = require('../lib/mediaMeta');
  originalFunctions = {
    resolveVideo: tiktokClient.resolveVideo,
    resolveShareUrl: tiktokClient.resolveShareUrl,
    extractHandle: tiktokClient.extractHandle,
    downloadToFile: resilientDownloader.downloadToFile,
    downloadThumb: mediaMeta.downloadThumb,
    setMediaMeta: mediaMeta.setMediaMeta,
    recordImport: mediaMeta.recordImport,
  };
  tiktokClient.resolveVideo = mock();
  tiktokClient.resolveShareUrl = mock(async (url) => url);
  tiktokClient.extractHandle = mock(() => null);
  downloadToFile = mock();
  resilientDownloader.downloadToFile = downloadToFile;
  mediaMeta.downloadThumb = mock(async () => null);
  mediaMeta.setMediaMeta = mock();
  mediaMeta.recordImport = mock();
  ({ downloadMedia, refreshMeta } = require('../lib/tiktokDownload'));
});

afterEach(() => {
  Object.assign(tiktokClient, {
    resolveVideo: originalFunctions.resolveVideo,
    resolveShareUrl: originalFunctions.resolveShareUrl,
    extractHandle: originalFunctions.extractHandle,
  });
  resilientDownloader.downloadToFile = originalFunctions.downloadToFile;
  Object.assign(mediaMeta, {
    downloadThumb: originalFunctions.downloadThumb,
    setMediaMeta: originalFunctions.setMediaMeta,
    recordImport: originalFunctions.recordImport,
  });
  process.env = origEnv;
  fs.rmSync(mediaDir, { recursive: true, force: true });
  fs.rmSync(dataDir, { recursive: true, force: true });
  clearTargetModules();
});

describe('tiktokDownload.downloadMedia', () => {
  it('propagates a resolve failure without touching disk', async () => {
    tiktokClient.resolveVideo.mockResolvedValue({ ok: false, error: 'all_strategies_failed' });

    const result = await downloadMedia('https://vt.tiktok.com/x', mediaDir);

    expect(result).toEqual({ ok: false, error: 'all_strategies_failed' });
    expect(downloadToFile).not.toHaveBeenCalled();
  });

  it('downloads a video and returns a video file descriptor', async () => {
    tiktokClient.resolveVideo.mockResolvedValue({
      ok: true,
      videoUrl: 'https://cdn.example/clean.mp4',
      videoCandidates: [{ url: 'https://cdn.example/clean.mp4' }],
    });
    downloadToFile.mockResolvedValue({ ok: true });

    const result = await downloadMedia('https://vt.tiktok.com/x', mediaDir);

    expect(result.ok).toBe(true);
    expect(result.files).toHaveLength(1);
    expect(result.files[0].type).toBe('video');
    expect(result.files[0].url).toMatch(/^\/media-files\/tiktok-.*\.mp4$/);
    expect(downloadToFile).toHaveBeenCalledWith(
      [{ url: 'https://cdn.example/clean.mp4' }],
      expect.stringContaining(mediaDir),
    );
  });

  it('downloads each image of a photo post', async () => {
    tiktokClient.resolveVideo.mockResolvedValue({
      ok: true,
      isPhotoPost: true,
      images: ['https://cdn.example/1.jpg', 'https://cdn.example/2.jpg'],
    });
    downloadToFile.mockResolvedValue({ ok: true });

    const result = await downloadMedia('https://www.tiktok.com/@u/photo/1', mediaDir);

    expect(result.ok).toBe(true);
    expect(result.files).toHaveLength(2);
    expect(result.files.every((f) => f.type === 'image')).toBe(true);
    expect(downloadToFile).toHaveBeenCalledTimes(2);
  });

  it('keeps later downloads from a vaulted person out of the Library', async () => {
    const vault = require('../lib/vaultStore');
    vault.setPersonMembership('p1', 'Private', [], true, ['@private']);
    tiktokClient.resolveVideo.mockResolvedValue({
      ok: true,
      authorHandle: '@PRIVATE',
      videoUrl: 'https://cdn.example/clip.mp4',
    });
    downloadToFile.mockImplementation(async (_candidates, dest) => {
      expect(vault.isVaulted(path.basename(dest))).toBe(true);
      fs.writeFileSync(dest, 'video bytes');
      return { ok: true, size: 11 };
    });

    const result = await downloadMedia('https://vt.tiktok.com/x', mediaDir);
    expect(result.ok).toBe(true);
    expect(vault.list()[0]).toMatchObject({ size: 11, type: 'video' });
    expect(vault.personMediaUrls('p1')).toEqual([result.files[0].url]);
  });

  it('skips a failed image but keeps the rest of the photo post', async () => {
    tiktokClient.resolveVideo.mockResolvedValue({
      ok: true,
      isPhotoPost: true,
      images: ['https://cdn.example/1.jpg', 'https://cdn.example/2.jpg'],
    });
    downloadToFile.mockRejectedValueOnce(new Error('network')).mockResolvedValueOnce({ ok: true });

    const result = await downloadMedia('https://www.tiktok.com/@u/photo/1', mediaDir);

    expect(result.ok).toBe(true);
    expect(result.files).toHaveLength(1);
  });

  it('attaches the @handle extracted from the (possibly short-link-resolved) URL to a video file', async () => {
    tiktokClient.resolveVideo.mockResolvedValue({
      ok: true,
      videoUrl: 'https://cdn.example/clean.mp4',
    });
    tiktokClient.resolveShareUrl.mockResolvedValue(
      'https://www.tiktok.com/@example.creator/video/7000000000000000001',
    );
    tiktokClient.extractHandle.mockReturnValue('@example.creator');
    downloadToFile.mockResolvedValue({ ok: true });

    const result = await downloadMedia('https://vt.tiktok.com/x', mediaDir);

    expect(tiktokClient.resolveShareUrl).toHaveBeenCalledWith('https://vt.tiktok.com/x');
    expect(result.files[0].sourceHandle).toBe('@example.creator');
  });

  it('attaches the handle to every image of a photo post', async () => {
    tiktokClient.resolveVideo.mockResolvedValue({
      ok: true,
      isPhotoPost: true,
      images: ['https://cdn.example/1.jpg', 'https://cdn.example/2.jpg'],
    });
    tiktokClient.extractHandle.mockReturnValue('@example.creator');
    downloadToFile.mockResolvedValue({ ok: true });

    const result = await downloadMedia('https://www.tiktok.com/@example.creator/photo/1', mediaDir);

    expect(result.files.every((f) => f.sourceHandle === '@example.creator')).toBe(true);
  });

  it("leaves sourceHandle null (not throwing) when the handle can't be resolved", async () => {
    tiktokClient.resolveVideo.mockResolvedValue({
      ok: true,
      videoUrl: 'https://cdn.example/clean.mp4',
    });
    tiktokClient.resolveShareUrl.mockRejectedValue(new Error('short_link_unresolved'));
    downloadToFile.mockResolvedValue({ ok: true });

    const result = await downloadMedia('https://vt.tiktok.com/x', mediaDir);

    expect(result.ok).toBe(true);
    expect(result.files[0].sourceHandle).toBeNull();
  });

  it('persists the canonical (resolved) URL as sourceUrl, not the raw short link', async () => {
    // A short link has no extractable video/photo id at all — storing it
    // as sourceUrl used to make downloadProfilePosts()'s
    // alreadyDownloadedIds dedup never recognize this file as
    // already-downloaded on a later /download-profile or
    // /download-favorites run.
    tiktokClient.resolveVideo.mockResolvedValue({
      ok: true,
      videoUrl: 'https://cdn.example/clean.mp4',
    });
    tiktokClient.resolveShareUrl.mockResolvedValue(
      'https://www.tiktok.com/@example.creator/video/111',
    );
    downloadToFile.mockResolvedValue({ ok: true });

    await downloadMedia('https://vt.tiktok.com/x', mediaDir);

    expect(mediaMeta.recordImport).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ method: 'download' }),
      expect.objectContaining({ sourceUrl: 'https://www.tiktok.com/@example.creator/video/111' }),
    );
  });

  it('persists the canonical URL as sourceUrl for every image of a photo post too', async () => {
    tiktokClient.resolveVideo.mockResolvedValue({
      ok: true,
      isPhotoPost: true,
      images: ['https://cdn.example/1.jpg', 'https://cdn.example/2.jpg'],
    });
    tiktokClient.resolveShareUrl.mockResolvedValue(
      'https://www.tiktok.com/@example.creator/photo/222',
    );
    downloadToFile.mockResolvedValue({ ok: true });

    await downloadMedia('https://vt.tiktok.com/x', mediaDir);

    expect(mediaMeta.recordImport).toHaveBeenCalledTimes(2);
    for (const call of mediaMeta.recordImport.mock.calls) {
      expect(call[2].sourceUrl).toBe('https://www.tiktok.com/@example.creator/photo/222');
    }
  });

  it('falls back to the raw input URL as sourceUrl when resolveShareUrl fails', async () => {
    tiktokClient.resolveVideo.mockResolvedValue({
      ok: true,
      videoUrl: 'https://cdn.example/clean.mp4',
    });
    tiktokClient.resolveShareUrl.mockRejectedValue(new Error('short_link_unresolved'));
    downloadToFile.mockResolvedValue({ ok: true });

    await downloadMedia('https://vt.tiktok.com/x', mediaDir);

    expect(mediaMeta.recordImport).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ method: 'download' }),
      expect.objectContaining({ sourceUrl: 'https://vt.tiktok.com/x' }),
    );
  });

  it('persists metadata (author/stats/cover/date) for a downloaded video', async () => {
    tiktokClient.resolveVideo.mockResolvedValue({
      ok: true,
      videoUrl: 'https://cdn.example/clean.mp4',
      author: 'Example Creator Studio',
      authorHandle: '@example.creator',
      authorAvatar: 'https://cdn.example/avatar.jpg',
      coverUrl: 'https://cdn.example/cover.jpg',
      createTime: 1783279226,
      description: 'a caption',
      duration: 12,
      likes: 305620,
      plays: 4648608,
      shares: 13352,
      comments: 7538,
      downloadCount: 64708,
      collectCount: 31226,
    });
    downloadToFile.mockResolvedValue({ ok: true });
    mediaMeta.downloadThumb.mockImplementation(async (src, filename) =>
      src ? `/api/media/media-thumbs/${filename}` : null,
    );

    const result = await downloadMedia('https://vt.tiktok.com/x', mediaDir);

    const filename = result.files[0].url.replace('/media-files/', '');
    expect(mediaMeta.downloadThumb).toHaveBeenCalledWith(
      'https://cdn.example/cover.jpg',
      expect.stringContaining('-cover.jpg'),
    );
    expect(mediaMeta.downloadThumb).toHaveBeenCalledWith(
      'https://cdn.example/avatar.jpg',
      expect.stringContaining('-avatar.jpg'),
    );
    expect(mediaMeta.recordImport).toHaveBeenCalledWith(
      filename,
      expect.objectContaining({ method: 'download' }),
      {
        sourceUrl: 'https://vt.tiktok.com/x',
        author: 'Example Creator Studio',
        authorHandle: '@example.creator',
        authorAvatarUrl: expect.stringContaining('-avatar.jpg'),
        coverUrl: expect.stringContaining('-cover.jpg'),
        createdAt: 1783279226,
        description: 'a caption',
        duration: 12,
        stats: {
          likes: 305620,
          plays: 4648608,
          shares: 13352,
          comments: 7538,
          downloads: 64708,
          collects: 31226,
        },
      },
    );
  });

  it('persists metadata for a photo post with a shared avatar and no coverUrl', async () => {
    tiktokClient.resolveVideo.mockResolvedValue({
      ok: true,
      isPhotoPost: true,
      images: ['https://cdn.example/1.jpg', 'https://cdn.example/2.jpg'],
      author: 'Alice',
      authorAvatar: 'https://cdn.example/avatar.jpg',
      coverUrl: 'https://cdn.example/post-cover.jpg', // a photo post's "cover" is not per-image
    });
    downloadToFile.mockResolvedValue({ ok: true });
    mediaMeta.downloadThumb.mockImplementation(async (src, filename) =>
      src ? `/api/media/media-thumbs/${filename}` : null,
    );

    await downloadMedia('https://www.tiktok.com/@u/photo/1', mediaDir);

    // One shared avatar download for the whole post, not one per image
    // — and no cover download at all (nothing would ever reference it).
    expect(mediaMeta.downloadThumb).toHaveBeenCalledTimes(1);
    expect(mediaMeta.downloadThumb).toHaveBeenCalledWith(
      'https://cdn.example/avatar.jpg',
      expect.stringContaining('-avatar.jpg'),
    );
    expect(mediaMeta.recordImport).toHaveBeenCalledTimes(2); // once per image
    for (const call of mediaMeta.recordImport.mock.calls) {
      expect(call[2].coverUrl).toBeNull(); // images don't get a coverUrl
      expect(call[2].author).toBe('Alice');
    }
  });

  it('fails when no video URL/candidates are resolved', async () => {
    tiktokClient.resolveVideo.mockResolvedValue({ ok: true });

    const result = await downloadMedia('https://vt.tiktok.com/x', mediaDir);

    expect(result).toEqual({ ok: false, error: 'no_video_url' });
  });

  it('fails cleanly when the video download itself fails', async () => {
    tiktokClient.resolveVideo.mockResolvedValue({
      ok: true,
      videoUrl: 'https://cdn.example/clean.mp4',
    });
    downloadToFile.mockRejectedValue(new Error('all candidates failed'));

    const result = await downloadMedia('https://vt.tiktok.com/x', mediaDir);

    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/download_failed/);
  });
});

describe('tiktokDownload.refreshMeta', () => {
  it('re-resolves sourceUrl and merges fresh stats/description, not thumbs or post date', async () => {
    tiktokClient.resolveVideo.mockResolvedValue({
      ok: true,
      author: 'Alice',
      authorHandle: '@alice',
      description: 'updated caption',
      likes: 500,
      plays: 10000,
      shares: 3,
      comments: 7,
      createTime: 999, // must NOT end up in the merged meta — see below
    });

    const result = await refreshMeta('clip.mp4', 'https://tiktok.com/@alice/video/1');

    expect(result).toEqual({ ok: true, relPath: 'clip.mp4' });
    expect(tiktokClient.resolveVideo).toHaveBeenCalledWith(
      'https://tiktok.com/@alice/video/1',
      undefined,
      { metadataOnly: true },
    );
    expect(mediaMeta.setMediaMeta).toHaveBeenCalledWith('clip.mp4', {
      author: 'Alice',
      authorHandle: '@alice',
      description: 'updated caption',
      stats: {
        likes: 500,
        plays: 10000,
        shares: 3,
        comments: 7,
        downloads: null,
        collects: null,
      },
      metaFetchedAt: expect.any(Number),
    });
    const merged = mediaMeta.setMediaMeta.mock.calls[0][1];
    expect(merged).not.toHaveProperty('createdAt');
    expect(merged).not.toHaveProperty('coverUrl');
  });

  // A failed refresh records only when it was tried, so the next run moves
  // on to other files instead of retrying the same dead posts forever.
  it('reports failure and records only the attempt time when resolveVideo fails', async () => {
    tiktokClient.resolveVideo.mockResolvedValue({ ok: false, error: 'video_not_found' });

    const result = await refreshMeta('clip.mp4', 'https://tiktok.com/@alice/video/1');

    expect(result).toEqual({ ok: false, relPath: 'clip.mp4', error: 'video_not_found' });
    expect(mediaMeta.setMediaMeta).toHaveBeenCalledTimes(1);
    expect(mediaMeta.setMediaMeta).toHaveBeenCalledWith('clip.mp4', {
      metaAttemptedAt: expect.any(Number),
    });
  });

  it('reports failure (and does not throw) when resolveVideo itself throws', async () => {
    tiktokClient.resolveVideo.mockRejectedValue(new Error('network down'));

    const result = await refreshMeta('clip.mp4', 'https://tiktok.com/@alice/video/1');

    expect(result).toEqual({ ok: false, relPath: 'clip.mp4', error: 'network down' });
    expect(mediaMeta.setMediaMeta).toHaveBeenCalledWith('clip.mp4', {
      metaAttemptedAt: expect.any(Number),
    });
  });
});
