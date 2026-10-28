'use strict';

/**
 * TikTok video resolver — no-watermark direct/CDN URL lookup.
 *
 * Ported from MessageForge's plugins/tiktok.js `fetchWithWatermarkRemoval`,
 * stripped of the WhatsApp-send / Telegram-relay / local-download bits: this
 * module only resolves a shareable TikTok URL to a playable video URL (and
 * candidate mirrors), it never writes to disk. Callers (e.g. an HTTP client
 * on a phone) fetch the resolved URL themselves.
 */

const tiktokScraper = require('./tiktokProfileScraper');
const { requestValidatedUrl } = require('./resilientDownloader');

const TIKTOK_MOBILE_UA =
  'com.zhiliaoapp.musically/2022803040 (Linux; U; Android 10; en_US; Pixel 4; Build/QQ3A.200805.001; Cronet/TTNetVersion:5f9640e3 2021-04-21 QuicVersion:47946d2a 2020-10-14)';
const TIKTOK_MEDIA_HEADERS = {
  'User-Agent': TIKTOK_MOBILE_UA,
  Accept: '*/*',
  Referer: 'https://www.tiktok.com/',
};

// Matches both a canonical video permalink (/video/<id>) and a photo-post
// one (/photo/<id>) — TikTok redirects a short link to whichever of the two
// the post actually is, and the numeric id is drawn from the same id space
// either way (confirmed live: a /video/<id> URL built for a photo post by
// tiktokRoutes.js's downloadProfilePosts() downloads it correctly). Only
// matching /video/ used to make extractVideoId() silently fail on every
// photo post that arrived here via a short link (resolveShareUrl() follows
// the redirect to its real /photo/<id> form) — dedup in
// downloadProfilePosts()'s alreadyDownloadedIds never recognized them as
// already-downloaded, so a later /download-profile or /download-favorites
// run would re-download the same photo post over and over.
const AWEME_ID_RE = /\/(?:video|photo)\/(\d+)/;
const SHORT_LINK_RE = /^https?:\/\/(vm|vt)\.tiktok\.com\//i;
const HANDLE_RE = /\/@([\w.-]+)/;

/**
 * Pull the @handle out of a canonical https://www.tiktok.com/@user/video/<id>
 * URL — null for a short link (vm.tiktok.com/vt.tiktok.com) that hasn't been
 * resolved yet, or any URL without one. Callers wanting this for a share
 * link should resolveShareUrl() first.
 */
function extractHandle(canonicalUrl) {
  const match = HANDLE_RE.exec(canonicalUrl || '');
  return match ? `@${match[1]}` : null;
}

/**
 * Pull the numeric aweme/video id out of a
 * https://www.tiktok.com/@user/video/<id> URL (or any URL containing that
 * segment) — null if there isn't one. Two URLs for the same video can
 * legitimately differ (a handle rename, a short link vs. its resolved
 * canonical form, ...) while this id stays the same, so it's the right key
 * for "have we already downloaded this video" rather than comparing URLs
 * as opaque strings.
 */
function extractVideoId(url) {
  const match = AWEME_ID_RE.exec(url || '');
  return match ? match[1] : null;
}

async function fetchJson(url, { method = 'GET', headers, body, timeout = 25000 } = {}) {
  const response = await fetch(url, {
    method,
    headers,
    body,
    signal: AbortSignal.timeout(timeout),
  });
  const text = await response.text();
  let data = text;
  try {
    data = text ? JSON.parse(text) : text;
  } catch {
    // Axios's default silent JSON parsing leaves malformed JSON as text.
  }
  if (!response.ok) {
    const error = new Error(`Request failed with status code ${response.status}`);
    error.response = { status: response.status, data };
    throw error;
  }
  return { data, response };
}

/**
 * Follow a vm.tiktok.com/vt.tiktok.com short link to its canonical
 * https://www.tiktok.com/@user/video/<id> URL. Short-link tokens are not
 * usernames — resolveUsername() must never see one directly.
 */
async function resolveShareUrl(url) {
  let inputUrl;
  try {
    inputUrl = new URL(url);
  } catch {
    throw new Error('invalid_url');
  }
  if (!['http:', 'https:'].includes(inputUrl.protocol)) {
    throw new Error(`unsupported_protocol:${inputUrl.protocol}`);
  }
  if (inputUrl.username || inputUrl.password) throw new Error('url_credentials_not_allowed');
  if (!SHORT_LINK_RE.test(url)) return url;
  let currentUrl = url;
  let response;
  for (let redirects = 0; redirects <= 5; redirects++) {
    const parsed = new URL(currentUrl);
    const host = parsed.hostname.toLowerCase();
    if (
      !['http:', 'https:'].includes(parsed.protocol) ||
      (host !== 'tiktok.com' && !host.endsWith('.tiktok.com'))
    ) {
      throw new Error('unsafe_short_link_redirect');
    }
    response = await requestValidatedUrl(currentUrl, {
      headers: { 'User-Agent': 'Mozilla/5.0' },
      timeout: 15000,
    });
    const location = response.headers.location;
    if (![301, 302, 303, 307, 308].includes(response.statusCode) || !location) break;
    response.destroy();
    if (redirects === 5) throw new Error('short_link_unresolved');
    currentUrl = new URL(location, currentUrl).toString();
  }
  if (response.statusCode < 200 || response.statusCode >= 300) {
    response.destroy();
    const error = new Error(`Request failed with status code ${response.statusCode}`);
    error.response = { status: response.statusCode };
    throw error;
  }
  response.destroy();
  const finalUrl = currentUrl;
  if (!finalUrl) throw new Error('short_link_unresolved');
  return finalUrl;
}

const TIKWM_APIS = [
  (u) =>
    `https://tikwm.com/api/?url=${encodeURIComponent(u)}&count=1&cursor=0&comments=0&hair=0&algorithm=pro&source=copypaste&logo_method=raw&logo_adj=0`,
  (u) =>
    `https://tikwm.com/api/?url=${encodeURIComponent(u)}&count=1&cursor=0&comments=0&hair=0&algorithm=pro&source=copypaste&logo_method=remove&logo_adj=10`,
  (u) =>
    `https://tikwm.com/api/?url=${encodeURIComponent(u)}&count=1&cursor=0&comments=0&hair=0&algorithm=pro&source=copypaste&logo_method=raw&logo_adj=15`,
];

function parseTikWM(data) {
  const d = data?.data;
  if (!d) return null;

  // Shared across the photo-post and video branches below — TikWM's
  // richest strategy for this, so "grab as much as you can" mostly means
  // grabbing it here; the other (rarer, lower-priority) strategies below
  // don't have equivalents for most of this.
  const common = {
    authorHandle: d.author?.unique_id ? `@${d.author.unique_id}` : null,
    authorAvatar: d.author?.avatar || null,
    coverUrl: d.cover || d.origin_cover || d.ai_dynamic_cover || null,
    createTime: Number.isFinite(d.create_time) ? d.create_time : null,
    playCount: d.play_count,
    downloadCount: d.download_count,
    collectCount: d.collect_count,
  };

  if (d.images?.length) {
    return {
      ...common,
      images: d.images,
      isPhotoPost: true,
      author: d.author?.nickname || d.author?.name || 'Unknown',
      likes: d.digg_count,
      shares: d.share_count,
      comments: d.comment_count,
      description: d.title,
      api: 'TikWM',
    };
  }

  if (!d.play && !d.wmplay && !d.hdplay) return null;

  const wmField = d.wm;
  const hasWatermark = wmField === 1 || wmField === true || wmField === '1';

  return {
    ...common,
    // play/hdplay are TikWM's watermark-free URLs, wmplay carries the
    // watermark — prefer the clean ones first (this resolver's whole
    // point is no-watermark video), wmplay only as a last resort.
    videoUrl: d.play || d.hdplay || d.wmplay,
    videoCandidates: [
      d.play ? { label: 'TikWM play', url: d.play, headers: TIKTOK_MEDIA_HEADERS } : null,
      d.hdplay ? { label: 'TikWM hdplay', url: d.hdplay, headers: TIKTOK_MEDIA_HEADERS } : null,
      d.wmplay ? { label: 'TikWM wmplay', url: d.wmplay, headers: TIKTOK_MEDIA_HEADERS } : null,
      d.id
        ? {
            label: 'TikWM media proxy',
            url: `https://tikwm.com/video/media/play/${d.id}.mp4`,
            headers: TIKTOK_MEDIA_HEADERS,
          }
        : null,
    ].filter(Boolean),
    hdUrl: d.hdplay || null,
    wmplayUrl: d.wmplay || null,
    author: d.author?.nickname || d.author?.name || 'Unknown',
    likes: d.digg_count,
    plays: d.play_count,
    shares: d.share_count,
    comments: d.comment_count,
    duration: d.duration,
    description: d.title,
    hasWatermark,
    api: 'TikWM',
  };
}

const TIKLYDOWN_API = (u) =>
  `https://api.tiklydown.eu.org/api/download?url=${encodeURIComponent(u)}`;

function parseTiklydown(data) {
  if (!data?.videoUrl) return null;
  return {
    videoUrl: data.videoUrl,
    videoCandidates: [
      { label: 'Tiklydown video', url: data.videoUrl, headers: TIKTOK_MEDIA_HEADERS },
    ],
    author: data.author || 'Unknown',
    likes: data.stats?.digg_count,
    hasWatermark: false,
    api: 'Tiklydown',
  };
}

const MUSICALDOWN_API = (_u) => `https://api.musicaldown.com/download`;

function parseMusicaldown(data) {
  if (!data?.videoUrl) return null;
  return {
    videoUrl: data.videoUrl,
    videoCandidates: [
      { label: 'Musicaldown video', url: data.videoUrl, headers: TIKTOK_MEDIA_HEADERS },
    ],
    author: data.author || 'Unknown',
    hasWatermark: false,
    api: 'Musicaldown',
  };
}

/**
 * Try multiple watermark removal strategies in order of preference.
 * Returns the first successful result, or null if all fail.
 */
async function resolveVideo(url, quality) {
  const strategies = [];

  strategies.push({
    name: 'TikTok API',
    fetch: async () => {
      const canonicalUrl = await resolveShareUrl(url);
      const awemeId = canonicalUrl.match(AWEME_ID_RE)?.[1];
      if (!awemeId) throw new Error('no_video_id_in_url');

      const resolved = await tiktokScraper.resolveUsername(canonicalUrl);
      if (!resolved.ok) throw new Error(resolved.error);
      const posts = await tiktokScraper.fetchPosts(resolved.secUid, { count: 20 });
      if (!posts.ok || !posts.videos.length) throw new Error('no_videos');
      const video = posts.videos.find((v) => String(v.id) === awemeId);
      if (!video) throw new Error('video_not_found');
      if (!video.videoUrl) throw new Error('no_video_url');
      return {
        videoUrl: video.videoUrl,
        videoCandidates: [
          {
            label: 'TikTok API video',
            url: video.videoUrl,
            headers: TIKTOK_MEDIA_HEADERS,
          },
        ],
        author: video.author?.nickname || resolved.nickname || 'Unknown',
        authorHandle: video.author?.uniqueId ? `@${video.author.uniqueId}` : null,
        authorAvatar: video.author?.avatar || null,
        coverUrl: video.cover || null,
        createTime: Number.isFinite(video.createTime) ? video.createTime : null,
        likes: video.stats?.likeCount,
        plays: video.stats?.playCount,
        shares: video.stats?.shareCount,
        comments: video.stats?.commentCount,
        description: video.desc,
        duration: video.duration,
        hasWatermark: false,
        api: 'TikTok API',
      };
    },
  });

  for (const apiFn of TIKWM_APIS) {
    strategies.push({ name: 'TikWM', api: apiFn, parser: parseTikWM });
  }

  strategies.push({ name: 'Tiklydown', api: TIKLYDOWN_API, parser: parseTiklydown });
  strategies.push({ name: 'Musicaldown', api: MUSICALDOWN_API, parser: parseMusicaldown });

  for (const strategy of strategies) {
    try {
      let result;
      if (strategy.fetch) {
        result = await strategy.fetch();
      } else {
        let response;
        if (strategy.name === 'Musicaldown') {
          response = await fetchJson(strategy.api(url), {
            method: 'POST',
            timeout: 25000,
            headers: {
              'User-Agent': 'Mozilla/5.0',
              Accept: 'application/json',
              'Content-Type': 'application/x-www-form-urlencoded',
            },
            body: new URLSearchParams({ url }).toString(),
          });
        } else {
          response = await fetchJson(strategy.api(url), {
            timeout: 25000,
            headers: {
              'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36',
              Accept: 'application/json',
              Referer: 'https://tikwm.com/',
            },
          });
        }
        result = strategy.parser(response.data);
      }

      if (result) {
        if (quality === 'hd' && result.hdUrl) {
          result.videoUrl = result.hdUrl;
        }
        return { ok: true, ...result };
      }
    } catch {
      // try next strategy
    }
  }

  return { ok: false, error: 'all_strategies_failed' };
}

module.exports = {
  resolveVideo,
  resolveShareUrl,
  extractHandle,
  extractVideoId,
};
