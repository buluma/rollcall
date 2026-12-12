import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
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

  it('maps direct video metadata and photo messages and rejects non-TikTok inputs', async () => {
    extractor(config.TIKTOK_YTDLP_PATH, {
      url: 'https://cdn.example/video.mp4',
      uploader_id: 'Creator',
      like_count: 0,
      http_headers: { Referer: 'https://www.tiktok.com/' },
    });
    extractor(config.TIKTOK_GALLERY_DL_PATH, [
      [3, 'https://cdn.example/1.jpg', { extension: 'jpg', desc: 'Caption' }],
      [3, 'https://cdn.example/sound.mp3', { extension: 'mp3' }],
    ]);
    const video = await resolvePost('https://www.tiktok.com/@Creator/video/123');
    expect(video).toMatchObject({
      authorHandle: '@Creator',
      likes: 0,
      videoCandidates: [
        { url: 'https://cdn.example/video.mp4', headers: { Referer: 'https://www.tiktok.com/' } },
      ],
    });
    const photo = await resolvePost('https://www.tiktok.com/@Creator/photo/124');
    expect(photo).toMatchObject({
      isPhotoPost: true,
      images: ['https://cdn.example/1.jpg'],
      description: 'Caption',
    });
    expect(await resolvePost('https://example.com/@Creator/video/123')).toBeNull();
  });
});
