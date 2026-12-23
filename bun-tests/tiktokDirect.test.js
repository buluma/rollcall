import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
const config = require('../lib/config');
const { readFollowingExport, listPosts, resolvePost } = require('../lib/tiktokDirect');

describe('direct TikTok providers', () => {
  let dir;
  let original;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'rollcall-tiktok-test-'));
    original = { ...config };
    config.TIKTOK_FOLLOWING_EXPORT = join(dir, 'following.json');
    config.TIKTOK_YTDLP_PATH = join(dir, 'yt-dlp');
    config.TIKTOK_GALLERY_DL_PATH = join(dir, 'gallery-dl');
  });

  afterEach(() => {
    Object.assign(config, original);
    rmSync(dir, { recursive: true, force: true });
  });

  function extractor(binary, output) {
    writeFileSync(binary, `#!/bin/sh\ncat <<'JSON'\n${JSON.stringify(output)}\nJSON\n`, {
      mode: 0o755,
    });
  }

  // Writes `bytes` to the path after --output, like yt-dlp with --no-simulate, then prints JSON.
  function downloadingExtractor(binary, output, bytes) {
    writeFileSync(
      binary,
      `#!/bin/sh\nwhile [ "$#" -gt 0 ]; do\n  if [ "$1" = --output ]; then head -c ${bytes} /dev/zero > "$2"; fi\n  shift\ndone\ncat <<'JSON'\n${JSON.stringify(output)}\nJSON\n`,
      { mode: 0o755 },
    );
  }

  it('deduplicates export handles, pages locally, and scopes the list to its owner', async () => {
    const exportData = {
      Activity: {
        Following: {
          FollowingList: [{ UserName: 'Alice' }, { UserName: 'alice' }, { UserName: 'Bob' }],
        },
      },
    };
    writeFileSync(config.TIKTOK_FOLLOWING_EXPORT, JSON.stringify(exportData));
    const result = await readFollowingExport(config.TIKWM_FOLLOWING_USERNAME, 1);
    expect(result).toEqual({ ok: true, users: [{ uniqueId: 'Alice' }], total: 2, hasMore: true });
    expect(await readFollowingExport('someone.else', 1)).toBeNull();
    // Shapes TikTok's own JSON export uses: the array sits under a "Following" key.
    for (const shape of [
      { Activity: { 'Following List': { Following: [{ Date: 'd', UserName: 'Carol' }] } } },
      { 'Profile And Settings': { Following: { Following: [{ UserName: 'Carol' }] } } },
    ]) {
      writeFileSync(config.TIKTOK_FOLLOWING_EXPORT, JSON.stringify(shape));
      expect(await readFollowingExport(config.TIKWM_FOLLOWING_USERNAME, 5)).toMatchObject({
        ok: true,
        users: [{ uniqueId: 'Carol' }],
      });
    }
    writeFileSync(config.TIKTOK_FOLLOWING_EXPORT, '{}');
    expect((await readFollowingExport(config.TIKWM_FOLLOWING_USERNAME, 1)).ok).toBe(false);
  });

  it('preserves post types from a profile and drops duplicate and foreign URLs', async () => {
    extractor(config.TIKTOK_YTDLP_PATH, {
      entries: [
        { url: 'https://www.tiktok.com/@Creator/video/123' },
        { url: 'https://www.tiktok.com/@Creator/photo/124' },
        { url: 'https://www.tiktok.com/@Creator/video/123' },
        { url: 'https://example.com/@Creator/video/125' },
        { url: 'https://www.tiktok.com/@other/video/126' },
      ],
    });
    const result = await listPosts('Creator', 10);
    expect(result.videos.map(({ id, url }) => [id, url])).toEqual([
      ['123', 'https://www.tiktok.com/@Creator/video/123'],
      ['124', 'https://www.tiktok.com/@Creator/photo/124'],
    ]);
    expect((await listPosts('Creator', 1)).videos).toHaveLength(1);
  });

  it('downloads direct videos through yt-dlp and maps its metadata', async () => {
    downloadingExtractor(
      config.TIKTOK_YTDLP_PATH,
      {
        uploader: 'creator',
        uploader_id: '53279706535428096',
        channel: 'Creator Nickname',
        timestamp: '1733900000',
        like_count: 0,
      },
      2048,
    );
    const workDir = mkdtempSync(join(dir, 'work-'));
    const video = await resolvePost('https://www.tiktok.com/@Creator/video/123', undefined, {
      workDir,
    });
    expect(video).toMatchObject({
      ok: true,
      localFile: join(workDir, 'video.mp4'),
      author: 'Creator Nickname',
      authorHandle: '@Creator',
      createTime: 1733900000,
      likes: 0,
    });
    expect(readFileSync(video.localFile)).toHaveLength(2048);
    // Without a work directory there is nowhere to put the bytes.
    expect(await resolvePost('https://www.tiktok.com/@Creator/video/123')).toBeNull();

    downloadingExtractor(config.TIKTOK_YTDLP_PATH, {}, 10);
    expect(
      await resolvePost('https://www.tiktok.com/@Creator/video/123', undefined, {
        workDir: mkdtempSync(join(dir, 'work-')),
      }),
    ).toEqual({ ok: false, error: 'yt_dlp_extraction_failed' });
    expect(
      await resolvePost('https://example.com/@Creator/video/123', undefined, { workDir }),
    ).toBeNull();
  });

  it('keeps only image slides of a photo post and fails on a partial slide set', async () => {
    const post = {
      desc: 'Caption',
      createTime: '1733900000',
      stats: { diggCount: 5 },
      statsV2: { diggCount: '5', playCount: '12' },
      imagePost: { images: [{}, {}] },
    };
    extractor(config.TIKTOK_GALLERY_DL_PATH, [
      [2, post],
      [3, 'https://cdn.example/1.webp', { ...post, type: 'image', extension: 'webp' }],
      [3, 'https://cdn.example/2.jpeg', { ...post, type: 'image', extension: 'jpeg' }],
      [3, 'https://cdn.example/sound.mp3', { ...post, type: 'audio', extension: 'mp3' }],
    ]);
    const photo = await resolvePost('https://www.tiktok.com/@Creator/photo/124');
    expect(photo).toMatchObject({
      isPhotoPost: true,
      images: ['https://cdn.example/1.webp', 'https://cdn.example/2.jpeg'],
      description: 'Caption',
      createTime: 1733900000,
      likes: 5,
      plays: 12,
    });

    extractor(config.TIKTOK_GALLERY_DL_PATH, [
      [3, 'https://cdn.example/1.jpeg', { ...post, type: 'image', extension: 'jpeg' }],
    ]);
    expect(await resolvePost('https://www.tiktok.com/@Creator/photo/124')).toEqual({
      ok: false,
      error: 'gallery_dl_extraction_failed',
    });
  });

  it('fetches the slides of a photo post listed under a /video/ link, not its sound', async () => {
    // What yt-dlp reports for such a post: its only format is the soundtrack.
    downloadingExtractor(config.TIKTOK_YTDLP_PATH, { vcodec: 'none', acodec: 'mp4' }, 2048);
    const slide = { type: 'image', imagePost: { images: [{}] }, desc: 'Caption' };
    extractor(config.TIKTOK_GALLERY_DL_PATH, [[3, 'https://cdn.example/1.webp', slide]]);
    const url = 'https://www.tiktok.com/@Creator/video/124';
    const resolve = () => resolvePost(url, undefined, { workDir: mkdtempSync(join(dir, 'work-')) });

    const photo = await resolve();
    expect(photo).toMatchObject({
      ok: true,
      isPhotoPost: true,
      images: ['https://cdn.example/1.webp'],
      authorHandle: '@Creator',
      description: 'Caption',
    });
    expect(photo.localFile).toBeUndefined();

    // Failing lets the caller fall back to TikWM instead of saving the sound.
    extractor(config.TIKTOK_GALLERY_DL_PATH, []);
    expect(await resolve()).toEqual({ ok: false, error: 'gallery_dl_extraction_failed' });
    config.TIKTOK_GALLERY_DL_PATH = '';
    expect(await resolve()).toEqual({ ok: false, error: 'yt_dlp_extraction_failed' });
  });
});
