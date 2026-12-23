'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

jest.mock('../lib/tiktokClient', () => ({
  resolveVideo: jest.fn(),
  resolveShareUrl: jest.fn(async (url) => url),
  extractHandle: jest.fn(() => null),
}));
jest.mock('../lib/tiktokDirect', () => ({ resolvePost: jest.fn() }));
jest.mock('../lib/resilientDownloader', () => ({ downloadToFile: jest.fn() }));
jest.mock('../lib/vaultStore', () => ({
  captureAuthoredMedia: jest.fn(),
  removeItem: jest.fn(),
}));
// Real mediaMeta.js writes to <ROLLCALL_DATA_DIR>/media-meta.json — unmocked in
// this file, that'd default to <repo cwd>/data (no ROLLCALL_DATA_DIR is set
// here) and pollute the real repo directory on every test run. Mocked
// wholesale; persistence itself is covered by tests/mediaMeta.test.js.
jest.mock('../lib/mediaMeta', () => ({
  downloadThumb: jest.fn(async () => null),
  setMediaMeta: jest.fn(),
  recordImport: jest.fn(),
}));

const tiktokClient = require('../lib/tiktokClient');
const tiktokDirect = require('../lib/tiktokDirect');
const { downloadToFile } = require('../lib/resilientDownloader');
const mediaMeta = require('../lib/mediaMeta');
const vaultStore = require('../lib/vaultStore');
const { downloadMedia, refreshMeta } = require('../lib/tiktokDownload');

describe('tiktokDownload.downloadMedia', () => {
  let mediaDir;

  beforeEach(() => {
    jest.resetAllMocks();
    mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-download-'));
    // resetAllMocks() wipes the factory's default implementations too —
    // reinstate them here so every existing test (which doesn't care
    // about handle extraction) doesn't have to set these up itself.
    tiktokClient.resolveShareUrl.mockImplementation(async (url) => url);
    tiktokClient.extractHandle.mockReturnValue(null);
    mediaMeta.downloadThumb.mockResolvedValue(null);
  });

  afterEach(() => {
    fs.rmSync(mediaDir, { recursive: true, force: true });
  });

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

  it('uses direct video bytes and only fills missing metadata from TikWM', async () => {
    const url = 'https://www.tiktok.com/@u/video/1';
    let workDir;
    tiktokDirect.resolvePost.mockImplementation(async (_url, _quality, options) => {
      workDir = options.workDir;
      const localFile = path.join(workDir, 'video.mp4');
      fs.writeFileSync(localFile, Buffer.alloc(2048));
      return { ok: true, authorHandle: '@u', likes: 0, localFile };
    });
    tiktokClient.resolveVideo.mockResolvedValue({
      ok: true,
      likes: 99,
      playCount: 25,
      music: { id: '42' },
    });
    downloadToFile.mockResolvedValue({ size: 1024 });

    const result = await downloadMedia(url, mediaDir);
    expect(result.ok).toBe(true);
    // yt-dlp's file is moved into the library, not refetched from TikTok's CDN.
    expect(downloadToFile).not.toHaveBeenCalled();
    const saved = decodeURIComponent(result.files[0].url.replace('/media-files/', ''));
    expect(fs.statSync(path.join(mediaDir, saved)).size).toBe(2048);
    expect(path.dirname(workDir)).toBe(mediaDir);
    expect(path.basename(workDir)).toMatch(/^\.rollcall-download-/);
    expect(fs.existsSync(workDir)).toBe(false);
    expect(tiktokClient.resolveVideo).toHaveBeenCalledTimes(1);
    expect(tiktokClient.resolveVideo).toHaveBeenCalledWith(url, undefined, { metadataOnly: true });
    expect(mediaMeta.recordImport.mock.calls[0][2]).toMatchObject({
      stats: { likes: 0, plays: 25 },
      music: { id: '42' },
    });
  });

  it('falls back to TikWM if direct extraction succeeds but the CDN download fails', async () => {
    const url = 'https://www.tiktok.com/@u/video/1';
    const fallback = [{ url: 'https://cdn.example/fallback.mp4' }];
    tiktokDirect.resolvePost.mockResolvedValue({
      ok: true,
      videoCandidates: [{ url: 'https://cdn.example/direct.mp4' }],
    });
    tiktokClient.resolveVideo.mockResolvedValue({ ok: true, videoCandidates: fallback });
    downloadToFile
      .mockRejectedValueOnce(new Error('HTTP 403'))
      .mockResolvedValueOnce({ size: 1024 });

    expect((await downloadMedia(url, mediaDir)).ok).toBe(true);
    expect(tiktokClient.resolveVideo).toHaveBeenCalledWith(url, undefined, { preferTikwm: true });
    expect(downloadToFile).toHaveBeenCalledTimes(2);
    expect(downloadToFile.mock.calls[1][0]).toEqual(fallback);
    expect(mediaMeta.recordImport).toHaveBeenCalledTimes(1);
  });

  it('reports the direct failure alongside the TikWM failure when both fail', async () => {
    tiktokDirect.resolvePost.mockResolvedValue({ ok: false, error: 'yt_dlp_extraction_failed' });
    tiktokClient.resolveVideo.mockResolvedValue({ ok: false, error: 'fetch_failed:timeout' });

    const result = await downloadMedia('https://www.tiktok.com/@u/video/1', mediaDir);

    expect(result).toEqual({
      ok: false,
      error: 'yt_dlp_extraction_failed',
      fallbackError: 'fetch_failed:timeout',
    });
    expect(fs.readdirSync(mediaDir)).toEqual([]);
  });

  it('falls back to TikWM when yt-dlp is rate limited outside scheduled jobs', async () => {
    tiktokDirect.resolvePost.mockResolvedValue({ ok: false, error: 'rate_limited' });
    tiktokClient.resolveVideo.mockResolvedValue({
      ok: true,
      videoUrl: 'https://cdn.example/video',
      authorHandle: '@alice',
    });
    downloadToFile.mockImplementation(async (_, dest) => {
      fs.writeFileSync(dest, 'video');
      return { size: 5 };
    });
    const result = await downloadMedia('https://www.tiktok.com/@alice/video/123', mediaDir);
    expect(result.ok).toBe(true);
    expect(tiktokClient.resolveVideo).toHaveBeenCalledWith(
      'https://www.tiktok.com/@alice/video/123',
      undefined,
      { preferTikwm: true },
    );
  });

  it('stops a scheduled download when yt-dlp is rate limited', async () => {
    tiktokDirect.resolvePost.mockResolvedValue({ ok: false, error: 'rate_limited' });
    const result = await downloadMedia('https://www.tiktok.com/@alice/video/123', mediaDir, {
      scheduled: true,
    });
    expect(result).toEqual({ ok: false, error: 'rate_limited' });
    expect(tiktokClient.resolveVideo).not.toHaveBeenCalled();
  });

  it('keeps the other images of a manual photo post when one image is throttled', async () => {
    tiktokClient.resolveVideo.mockResolvedValue({
      ok: true,
      isPhotoPost: true,
      images: ['https://cdn.example/a', 'https://cdn.example/b'],
    });
    downloadToFile
      .mockRejectedValueOnce(
        Object.assign(Error('HTTP 429'), { response: { status: 429 }, retryAfter: '90' }),
      )
      .mockImplementationOnce(async (_, dest) => {
        fs.writeFileSync(dest, 'second');
        return { size: 6 };
      });
    const result = await downloadMedia('https://www.tiktok.com/@u/photo/1', mediaDir);
    expect(result.ok).toBe(true);
    expect(result.error).toBeUndefined();
    expect(result.files).toHaveLength(1);
  });

  it('stages fallback video bytes until Vault registration and publishes once', async () => {
    tiktokClient.resolveVideo.mockResolvedValue({
      ok: true,
      videoUrl: 'https://cdn.example/video',
      authorHandle: '@alice',
    });
    downloadToFile.mockImplementation(async (_, dest, options) => {
      expect(options.bytesPerSecond).toBe(65536);
      fs.writeFileSync(dest, 'video');
      return { size: 5 };
    });
    vaultStore.captureAuthoredMedia.mockImplementationOnce((file) => {
      expect(fs.existsSync(path.join(mediaDir, file.storageName))).toBe(false);
      return 'private';
    });
    const result = await downloadMedia('https://www.tiktok.com/@alice/video/123', mediaDir, {
      scheduled: true,
      bytesPerSecond: 65536,
      importJobId: 'job',
    });
    expect(result.ok).toBe(true);
    expect(fs.readdirSync(mediaDir)).toHaveLength(1);
    expect(mediaMeta.recordImport).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ importJobId: 'job' }),
      expect.objectContaining({ authorHandle: '@alice' }),
    );
  });

  it('keeps scheduled albums unpublished when a later image is throttled', async () => {
    tiktokClient.resolveVideo.mockResolvedValue({
      ok: true,
      isPhotoPost: true,
      images: ['https://cdn.example/a', 'https://cdn.example/b'],
    });
    downloadToFile
      .mockImplementationOnce(async (_, dest) => {
        fs.writeFileSync(dest, 'first');
        return { size: 5 };
      })
      .mockRejectedValueOnce(
        Object.assign(Error('HTTP 429'), { response: { status: 429 }, retryAfter: '90' }),
      );
    const result = await downloadMedia('https://www.tiktok.com/@u/photo/1', mediaDir, {
      scheduled: true,
    });
    expect(result).toMatchObject({ ok: false, error: 'rate_limited', retryAfter: '90' });
    expect(mediaMeta.recordImport).not.toHaveBeenCalled();
    expect(fs.readdirSync(mediaDir)).toEqual([]);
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

  it('registers authored media before writing it and drops the record on download failure', async () => {
    tiktokClient.resolveVideo.mockResolvedValue({
      ok: true,
      authorHandle: '@private',
      videoUrl: 'https://cdn.example/clip.mp4',
    });
    vaultStore.captureAuthoredMedia.mockReturnValue('vault-pending');
    let registration;
    downloadToFile.mockImplementation(async (_candidates, dest) => {
      registration = {
        filename: path.basename(dest),
        call: vaultStore.captureAuthoredMedia.mock.calls[0],
      };
      throw new Error('download failed');
    });

    expect((await downloadMedia('https://vt.tiktok.com/x', mediaDir)).ok).toBe(false);
    expect(registration.call).toEqual([
      expect.objectContaining({ storageName: registration.filename, type: 'video' }),
      '@private',
      null,
    ]);
    expect(vaultStore.removeItem).toHaveBeenCalledWith('vault-pending');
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

  it('persists the sound the post uses (RC-75)', async () => {
    const music = {
      id: '7301234567890123456',
      title: 'Espresso',
      author: 'Sabrina',
      original: false,
    };
    tiktokClient.resolveVideo.mockResolvedValue({
      ok: true,
      videoUrl: 'https://cdn.example/clean.mp4',
      music,
    });
    downloadToFile.mockResolvedValue({ ok: true });

    await downloadMedia('https://www.tiktok.com/@a/video/1', mediaDir);

    expect(mediaMeta.recordImport).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ method: 'download' }),
      expect.objectContaining({ music }),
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
  beforeEach(() => {
    jest.resetAllMocks();
  });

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

  it('fills in the sound when the refresh finds one, and keeps a stored one when it does not', async () => {
    const music = { id: '1', title: 'Song', author: 'Band', original: false };
    tiktokClient.resolveVideo.mockResolvedValueOnce({ ok: true, music });
    await refreshMeta('clip.mp4', 'https://tiktok.com/@alice/video/1');
    expect(mediaMeta.setMediaMeta.mock.calls[0][1].music).toEqual(music);

    tiktokClient.resolveVideo.mockResolvedValueOnce({ ok: true, music: null });
    await refreshMeta('clip.mp4', 'https://tiktok.com/@alice/video/1');
    expect(mediaMeta.setMediaMeta.mock.calls[1][1]).not.toHaveProperty('music');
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

describe('tiktokDownload.removeOrphanWorkDirs', () => {
  const { removeOrphanWorkDirs } = require('../lib/tiktokDownload');
  let mediaDir;
  beforeEach(() => {
    mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-orphans-'));
  });
  afterEach(() => fs.rmSync(mediaDir, { recursive: true, force: true }));

  it('removes work dirs a restart left behind, empty or holding a partial file, and nothing else', () => {
    fs.mkdirSync(path.join(mediaDir, '.rollcall-download-empty'));
    fs.mkdirSync(path.join(mediaDir, '.rollcall-download-partial'));
    fs.writeFileSync(path.join(mediaDir, '.rollcall-download-partial', 'video.mp4'), 'partial');
    fs.writeFileSync(path.join(mediaDir, '.rollcall-download-file'), 'not a dir');
    fs.writeFileSync(path.join(mediaDir, 'tiktok-1.mp4'), 'media');
    fs.mkdirSync(path.join(mediaDir, 'album'));

    expect(removeOrphanWorkDirs(mediaDir)).toBe(2);
    expect(fs.readdirSync(mediaDir).sort()).toEqual([
      '.rollcall-download-file',
      'album',
      'tiktok-1.mp4',
    ]);
  });

  it('treats a missing media dir as nothing to clean', () => {
    expect(removeOrphanWorkDirs(path.join(mediaDir, 'missing'))).toBe(0);
  });
});
