'use strict';

const { execFile } = require('node:child_process');
const { readFile } = require('node:fs/promises');
const { promisify } = require('node:util');
const config = require('./config');
const { normalizeMusic } = require('./tiktokMusic');

const run = promisify(execFile);
const HANDLE = /^[a-z0-9_.]{1,32}$/i;
const POST = /^\/@([a-z0-9_.]{1,32})\/(video|photo)\/(\d+)\/?$/i;

function parsePost(value) {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    const match = POST.exec(url.pathname);
    if (
      url.protocol !== 'https:' ||
      url.port ||
      url.username ||
      url.password ||
      !['www.tiktok.com', 'tiktok.com'].includes(url.hostname) ||
      !match
    )
      return null;
    const [, handle, type, id] = match;
    return { handle, type, id, url: `https://www.tiktok.com/@${handle}/${type}/${id}` };
  } catch {
    return null;
  }
}

async function extract(binary, args, timeout) {
  const { stdout } = await run(binary, args, { timeout, maxBuffer: 8 * 1024 * 1024 });
  return JSON.parse(stdout);
}

function failure(provider, error) {
  // Child process errors can carry the full output and signed media URLs.
  return {
    ok: false,
    error: `${provider}_${error?.code === 'ENOENT' ? 'not_installed' : 'extraction_failed'}`,
  };
}

const YTDLP_ARGS = [
  '--ignore-config',
  '--socket-timeout',
  '12',
  '--extractor-retries',
  '0',
  '--dump-single-json',
];

async function listPosts(handle, count = 30) {
  if (!HANDLE.test(handle)) return { ok: false, error: 'invalid_username' };
  const limit = Math.min(300, Math.max(1, Math.trunc(count) || 30));
  try {
    const { entries } = await extract(
      config.TIKTOK_YTDLP_PATH,
      [
        ...YTDLP_ARGS,
        '--flat-playlist',
        '--playlist-end',
        String(limit),
        '--',
        `https://www.tiktok.com/@${handle}`,
      ],
      120_000,
    );
    if (!Array.isArray(entries)) return failure('yt_dlp');
    const posts = new Map();
    const name = handle.toLowerCase();
    for (const entry of entries) {
      const post = parsePost(entry?.url);
      if (post?.handle.toLowerCase() !== name || posts.has(post.id)) continue;
      posts.set(post.id, {
        id: post.id,
        url: post.url,
        desc: entry.description || entry.title || '',
      });
      if (posts.size === limit) break;
    }
    if (entries.length && !posts.size) return failure('yt_dlp');
    return { ok: true, videos: [...posts.values()] };
  } catch (error) {
    return failure('yt_dlp', error);
  }
}

async function resolvePost(url, quality) {
  const post = parsePost(url);
  if (!post) return null;
  const gallery = config.TIKTOK_GALLERY_DL_PATH;
  const ytdlp = config.TIKTOK_YTDLP_PATH;
  try {
    if (post.type === 'photo' && gallery) {
      const messages = await extract(
        gallery,
        ['--config-ignore', '--http-timeout', '12', '--retries', '0', '-j', '--', post.url],
        35_000,
      );
      // gallery-dl message type 3 is a downloadable URL.
      const images = messages.filter(
        ([type, link, data]) =>
          type === 3 && typeof link === 'string' && ['jpg', 'jpeg'].includes(data?.extension),
      );
      if (!images.length) return failure('gallery_dl');
      const metadata = images[0][2];
      return {
        ok: true,
        isPhotoPost: true,
        images: images.map(([, link]) => link),
        author: metadata.author?.nickname || post.handle,
        authorHandle: `@${post.handle}`,
        authorAvatar: metadata.author?.avatarLarger,
        description: metadata.desc,
        createTime: metadata.createTime,
        likes: metadata.stats?.diggCount,
        plays: metadata.stats?.playCount,
        shares: metadata.stats?.shareCount,
        comments: metadata.stats?.commentCount,
        music: normalizeMusic(metadata.music),
      };
    }
    if (post.type !== 'video' || !ytdlp) return null;
    // Prefer AVC for normal browser playback and the best MP4 for explicit HD requests.
    const format = quality === 'hd' ? 'b[ext=mp4]' : 'b[ext=mp4][vcodec^=avc1]/b[ext=mp4]';
    const video = await extract(
      ytdlp,
      [...YTDLP_ARGS, '--no-playlist', '--format', format, '--', post.url],
      35_000,
    );
    if (!video.url) return failure('yt_dlp');
    return {
      ok: true,
      videoCandidates: [{ url: video.url, headers: video.http_headers }],
      author: video.uploader || post.handle,
      authorHandle: `@${post.handle}`,
      coverUrl: video.thumbnail,
      description: video.description,
      createTime: video.timestamp,
      duration: video.duration,
      likes: video.like_count,
      plays: video.view_count,
      comments: video.comment_count,
    };
  } catch (error) {
    return failure(post.type === 'photo' ? 'gallery_dl' : 'yt_dlp', error);
  }
}

function findFollowingList(object) {
  if (!object || typeof object !== 'object' || Array.isArray(object)) return null;
  for (const [key, value] of Object.entries(object)) {
    if (/^following\s*list$/i.test(key) && Array.isArray(value)) return value;
    const nested = findFollowingList(value);
    if (nested) return nested;
  }
  return null;
}

async function readFollowingExport(owner, count = 30) {
  const file = config.TIKTOK_FOLLOWING_EXPORT;
  const ownerHandle = owner.trim().replace(/^@/, '').toLowerCase();
  if (
    !file ||
    ownerHandle !== config.TIKWM_FOLLOWING_USERNAME.trim().replace(/^@/, '').toLowerCase()
  ) {
    return null;
  }
  try {
    const data = JSON.parse(await readFile(file, 'utf8'));
    const list = Array.isArray(data) ? data : findFollowingList(data);
    if (!list) return { ok: false, error: 'following_list_not_found' };
    const users = new Map();
    for (const entry of list) {
      const value =
        typeof entry === 'string' ? entry : (entry?.UserName ?? entry?.Username ?? entry?.username);
      if (typeof value !== 'string') continue;
      const handle = value.trim().replace(/^@/, '');
      if (!HANDLE.test(handle)) continue;
      const key = handle.toLowerCase();
      if (!users.has(key)) users.set(key, { uniqueId: handle });
    }
    if (list.length && !users.size)
      return { ok: false, error: 'following_list_has_no_valid_handles' };
    return {
      ok: true,
      users: [...users.values()].slice(0, count),
      total: users.size,
      hasMore: users.size > count,
    };
  } catch (error) {
    return {
      ok: false,
      error: error.code === 'ENOENT' ? 'following_export_not_found' : 'following_export_unreadable',
    };
  }
}

module.exports = { listPosts, resolvePost, readFollowingExport };
