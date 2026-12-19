'use strict';

/**
 * TikTok profile scraper.
 *
 * Uses a two-phase approach:
 *   1. resolveUsername() — web-scrapes the TikTok profile page to extract
 *      secUid from __UNIVERSAL_DATA_FOR_REHYDRATION__ (or legacy payloads).
 *      A plain HTTP GET is tried first (cheap); TikTok now gates that page
 *      behind a WAF JS challenge (a "Please wait..." stub with no SSR data
 *      at all — no CAPTCHA, just requires running the page's JS), so a
 *      failed plain fetch falls back to rendering the page in headless
 *      Chromium via Playwright, which clears the challenge like a normal
 *      browser would.
 *   2. fetchProfile() — calls TikTok's internal /aweme/v1/user/profile/ API
 *      for full stats (followers, likes, etc.). KNOWN BROKEN as of 2026-09,
 *      see its own docstring — resolveUsername()'s own scrape already
 *      covers equivalent stats, so this isn't fixed.
 *   3. fetchPosts() — calls TikTok's internal /aweme/v1/aweme/post/ for
 *      video listing with pagination. Also KNOWN BROKEN, and unlike
 *      fetchProfile() this one's a real functional loss (no video list, no
 *      way to download a profile) — see fetchPostsViaTikwmApi() below for
 *      the actual fix getProfileWithPosts() uses instead.
 *   3b. fetchPostsViaTikwmApi() — the real video-list source: the paid
 *      tikwmapi.com API (https://tikwmapi.com), metered on a free tier.
 *      Deliberately only wired into getProfileWithPosts(), not into
 *      per-video resolve/download — see its own docstring. One page per
 *      call; fetchAllPostsViaTikwmApi() walks its cursor across multiple
 *      calls so a profile download isn't stuck at whatever the first page
 *      happens to return.
 *   4. getProfileWithPosts() — uses yt-dlp for post listing when configured,
 *      falling back to the tikwmapi.com listing when that fails and a key is set.
 *      The stalk command and POST /tiktok/download-profile share this entry point.
 *
 * The internal API uses the same endpoint, headers, and device-id that
 * third-party packages like @xct007/tiktok-scraper rely on.
 */

const http = require('./fetchTransport');
const tiktokDirect = require('./tiktokDirect');
const { normalizeMusic } = require('./tiktokMusic');
const { JSDOM } = require('jsdom');
const { chromium } = require('playwright');
const config = require('./config');
const logger = require('./logger');

const WEB_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.5',
};

const API_BASE = config.TIKTOK_API_BASE_URL;
const API_HEADERS = {
  'User-Agent': 'okhttp/3.14.9',
};

function randomDeviceId() {
  let id = '';
  for (let i = 0; i < 19; i++) id += Math.floor(Math.random() * 10);
  return id;
}

/**
 * Normalise a TikTok username: strip @, URL prefix, trailing junk.
 */
function normaliseUsername(input) {
  let name = String(input || '').trim();
  const urlMatch = name.match(/(?:tiktok\.com|vm\.tiktok\.com)\/(?:@)?([a-zA-Z0-9_.]+)/);
  if (urlMatch) return urlMatch[1];
  name = name.replace(/^@/, '');
  name = name.replace(/[^a-zA-Z0-9_.].*$/, '');
  return name || null;
}

function extractUser(json) {
  return (
    json?.__DEFAULT_SCOPE__?.['webapp.user-detail']?.userInfo?.user ||
    json?.props?.pageProps?.userData?.user ||
    json?.props?.pageProps?.userInfo?.user ||
    json?.props?.pageProps?.user ||
    null
  );
}

// TikTok's current profile-page payload keeps stats as a sibling of `user`,
// not inlined onto it (unlike some legacy shapes, which is why buildResult
// below still falls back to reading these fields off `user` itself).
function extractStats(json, uid) {
  return (
    json?.__DEFAULT_SCOPE__?.['webapp.user-detail']?.userInfo?.stats ||
    json?.props?.pageProps?.userData?.stats ||
    json?.props?.pageProps?.userInfo?.stats ||
    json?.props?.pageProps?.stats ||
    (uid ? json?.UserModule?.stats?.[uid] : null) ||
    null
  );
}

function buildResult(user, stats, name) {
  return {
    ok: true,
    secUid: user.secUid,
    userId: user.id || user.uid,
    uniqueId: user.uniqueId || name,
    nickname: user.nickname,
    signature: user.signature,
    avatar: user.avatarLarger || user.avatarMedium || user.avatarThumb,
    verified: !!user.verified,
    private: !!user.privateAccount,
    followerCount: stats?.followerCount ?? user.followerCount,
    followingCount: stats?.followingCount ?? user.followingCount,
    heartCount: stats?.heartCount ?? stats?.heart ?? user.heartCount ?? user.totalFavorited,
    videoCount: stats?.videoCount ?? user.videoCount ?? user.awemeCount,
  };
}

/**
 * Pulls secUid + base identity out of a TikTok profile page's HTML, trying
 * every known payload shape in turn. Returns null (not a throw) when none
 * of them match — e.g. the page is a WAF challenge stub with no SSR data at
 * all, which resolveUsername() treats as "try the next fetch strategy",
 * not a hard failure. Returns `{ok: false, error: 'user_not_found'}` when
 * the payload itself says the account doesn't exist.
 */
function extractSecUidResult(html, name) {
  // 1. __UNIVERSAL_DATA_FOR_REHYDRATION__ (current TikTok SSR)
  const uniMatch = html.match(
    /<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__"[^>]*>([\s\S]*?)<\/script>/,
  );
  if (uniMatch) {
    try {
      const json = JSON.parse(uniMatch[1]);
      const user = extractUser(json);
      if (user?.secUid) return buildResult(user, extractStats(json), name);
      // TikTok serves a 200 with this status ("Couldn't find this
      // account") for deleted, banned and renamed-away handles, confirmed
      // live 2026-11-22 (RC-33). Without it the page just looks like it
      // has no secUid, and the caller reports the vaguer secUid_not_found.
      if (json?.__DEFAULT_SCOPE__?.['webapp.user-detail']?.statusCode === 10221) {
        return { ok: false, error: 'user_not_found' };
      }
    } catch {
      // fall through
    }
  }

  // 2. __NEXT_DATA__ (legacy Next.js)
  const nextMatch = html.match(/<script[^>]*id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
  if (nextMatch) {
    try {
      const json = JSON.parse(nextMatch[1]);
      const user = extractUser(json);
      if (user?.secUid) return buildResult(user, extractStats(json), name);
    } catch {
      // fall through
    }
  }

  // 3. SIGI_STATE (legacy SPA)
  const sigiMatch = html.match(/<script[^>]*id="SIGI_STATE"[^>]*>([\s\S]*?)<\/script>/);
  if (sigiMatch) {
    try {
      const json = JSON.parse(sigiMatch[1]);
      const uid = Object.keys(json?.UserModule?.users || {})[0];
      const user = uid ? json.UserModule.users[uid] : null;
      if (user?.secUid) return buildResult(user, extractStats(json, uid), name);
    } catch {
      // fall through
    }
  }

  // 4. Meta tag fallback
  try {
    const dom = new JSDOM(html);
    const metaUser = dom.window.document.querySelector('meta[name="user-info"]')?.content?.trim();
    if (metaUser) {
      const parsed = JSON.parse(metaUser);
      if (parsed?.secUid) {
        return { ok: true, secUid: parsed.secUid, userId: parsed.userId, uniqueId: name };
      }
    }
  } catch {
    // give up
  }

  return null;
}

// Lazily launched, kept warm across calls — a launch+close per request
// costs a second or two on top of the WAF-challenge render itself, and
// getProfileWithPosts()/stalk are typically called in bursts. Never closed
// automatically (matches this codebase's other spawned-process helpers,
// e.g. faceIndexer.js's ffmpeg calls) — closeBrowser() below is exposed for
// tests and for a host app's own graceful shutdown.
let browserPromise = null;
async function getBrowser() {
  // Keep a local reference before the await below — otherwise two
  // concurrent callers that both find a dead browser here could each
  // clear the shared slot and each launch their own replacement, leaking
  // whichever one loses the race untracked by closeBrowser().
  const current = browserPromise;
  if (current) {
    const browser = await current.catch(() => null);
    // Headless Chromium can crash or get closed out from under us
    // between calls (OOM, an external kill, ...) — isConnected() catches
    // that so a dead instance doesn't get handed back and used forever;
    // relaunch below instead.
    if (browser?.isConnected()) return browser;
    if (browserPromise === current) {
      browserPromise = null;
    } else {
      // Someone else already installed a replacement while we were
      // awaiting `current` — use theirs instead of racing a launch.
      return getBrowser();
    }
  }
  if (!browserPromise) {
    const launching = chromium.launch({ headless: true });
    browserPromise = launching;
    launching.catch(() => {
      if (browserPromise === launching) browserPromise = null;
    });
  }
  return browserPromise;
}

async function closeBrowser() {
  if (!browserPromise) return;
  const browser = await browserPromise.catch(() => null);
  browserPromise = null;
  if (browser) await browser.close().catch(() => {});
}

/**
 * Renders `url` in headless Chromium and returns its {status, html} —
 * TikTok's WAF challenge is a JS puzzle a real browser clears on its own
 * (no CAPTCHA, no click), so this is plain navigation, not challenge-
 * solving logic. Waits for one of the known SSR payload script tags to
 * show up in the DOM (they're `display:none` by nature, so this checks for
 * presence, not visibility) rather than a fixed delay — faster when the
 * challenge clears quickly, and still gives it up to `timeoutMs` when it
 * doesn't. `status` is surfaced (TikTok's own fetch() path treats a 404
 * specially — see resolveUsername) even though this site currently returns
 * 200 for every profile, missing or not; keeping this path's contract in
 * sync with that one costs nothing and covers TikTok reverting to it.
 */
async function fetchHtmlViaBrowser(url, timeoutMs = 20000) {
  const browser = await getBrowser();
  const page = await browser.newPage({ userAgent: WEB_HEADERS['User-Agent'] });
  try {
    const response = await page.goto(url, {
      waitUntil: 'domcontentloaded',
      timeout: timeoutMs,
    });
    // A string expression (evaluated in the page, not this file's Node
    // context) rather than a function — keeps this file's own `document`
    // reference from tripping the Node ESLint config's no-undef.
    await page
      .waitForFunction(
        `document.getElementById('__UNIVERSAL_DATA_FOR_REHYDRATION__') ||
                 document.getElementById('__NEXT_DATA__') ||
                 document.getElementById('SIGI_STATE')`,
        null,
        { timeout: timeoutMs },
      )
      .catch(() => {
        // Times out for a genuinely missing/private/banned profile
        // too, not just a slow challenge — extractSecUidResult()
        // below is what actually decides pass/fail either way.
      });
    return { status: response?.status() ?? null, html: await page.content() };
  } finally {
    await page.close().catch(() => {});
  }
}

/**
 * Phase 1 — Extract secUid + base identity from TikTok's web profile page.
 * Handles __UNIVERSAL_DATA_FOR_REHYDRATION__ (current SSR),
 * __NEXT_DATA__ and SIGI_STATE (legacy payloads).
 */
async function resolveUsername(username) {
  const name = normaliseUsername(username);
  if (!name) return { ok: false, error: 'invalid_username' };
  const url = `${config.TIKTOK_WEB_BASE_URL}/@${name}`;

  // Fast path: a plain GET is cheap and works whenever TikTok's WAF
  // doesn't gate this particular request — harmless extra round-trip on
  // the days it does.
  try {
    const res = await http.get(url, { headers: WEB_HEADERS, timeout: 15000 });
    const result = extractSecUidResult(res.data, name);
    if (result) return result;
  } catch (err) {
    if (err.response?.status === 404) return { ok: false, error: 'user_not_found' };
    // network hiccup, WAF block, etc. — fall through to the browser path
  }

  // Slow path: render the page in headless Chromium so the WAF's JS
  // challenge actually gets to run.
  try {
    const { status, html } = await fetchHtmlViaBrowser(url);
    if (status === 404) return { ok: false, error: 'user_not_found' };
    const result = extractSecUidResult(html, name);
    if (result) return result;
  } catch (err) {
    return { ok: false, error: `browser_fetch_failed:${err.message}` };
  }

  return { ok: false, error: 'secUid_not_found' };
}

/**
 * Phase 2 — Fetch full profile stats from TikTok internal API.
 * Requires secUid obtained from resolveUsername().
 *
 * KNOWN BROKEN as of 2026-09: this legacy mobile-app API
 * (api22-normal-c-alisg.tiktokv.com/aweme/v1/...) now consistently returns
 * HTTP 200 with an empty body (content-length: 0) and a
 * `tt-ticket-guard-result: 0` response header — TikTok gates it behind a
 * request-signing check (X-Gorgon/X-Khronos or similar) this code never
 * implemented, and an empty string's `.status_code` is `undefined`, hence
 * the `api_error:undefined` this and fetchPosts() below both surface.
 * Verified via 3/3 reproducible failures against a real, known-good
 * secUid — not intermittent/rate-limiting, the endpoint is just dead for
 * an unsigned request. resolveUsername() above is unaffected (occasional
 * WAF-timing flakiness only, not this) and its own page-scrape result
 * already carries equivalent stats via buildResult()'s extractStats() —
 * this call being broken doesn't lose that data.
 *
 * fetchPosts() below is the real loss: it's the only source of a video
 * list, and the profile page's own SSR itemList (which would sidestep this
 * API entirely) came back empty in testing — TikTok lazy-loads the video
 * grid client-side for at least some accounts, so there's no free win
 * there either. A real fix means either implementing TikTok's
 * request-signing (fragile, shifts constantly, most third-party libs treat
 * it as an ongoing arms race) or reworking fetchPosts to intercept the
 * *browser's own* authenticated request for the video list while
 * rendering the page in Playwright — same idea resolveUsername's fallback
 * already uses fetchHtmlViaBrowser() for, just capturing a network
 * response instead of the DOM. Neither is a quick patch; flagged rather
 * than attempted here.
 */
async function fetchProfile(secUid, options = {}) {
  if (!secUid) return { ok: false, error: 'secUid_required' };

  const count = options.count || 35;
  const cursor = options.cursor || 0;

  try {
    const deviceId = randomDeviceId();
    const url = `${API_BASE}/aweme/v1/user/profile/other/?device_id=${deviceId}&version_code=34.0.0&language=en&app_name=musically_go&channel=googleplay&build_number=34.0.0&aid=1233&os=android&iid=${randomDeviceId()}`;

    const { data } = await http.post(
      url,
      { user_id: secUid, count, cursor },
      { headers: API_HEADERS, timeout: 15000 },
    );

    if (data.status_code === 0 && data.user) {
      const u = data.user;
      return {
        ok: true,
        profile: {
          uniqueId: u.uniqueId,
          nickname: u.nickname,
          signature: u.signature,
          avatar: u.avatarLarger || u.avatarMedium || u.avatarThumb,
          verified: !!u.verified,
          private: !!u.privateAccount,
          followerCount: u.followerCount || u.follower_count || 0,
          followingCount: u.followingCount || u.following_count || 0,
          heartCount: u.heartCount || u.total_favorited || u.heart || 0,
          videoCount: u.videoCount || u.awemeCount,
          region: u.region,
          language: u.language,
          duetSetting: u.duetSetting,
          stitchSetting: u.stitchSetting,
          commentSetting: u.commentSetting,
          openFavorite: u.openFavorite,
          isUnderAge18: u.isUnderAge18,
          secUid: u.secUid,
          userId: u.id || u.uid,
        },
        raw: u,
      };
    }

    return {
      ok: false,
      error: `api_error:${data.status_code}`,
      raw: data,
    };
  } catch (err) {
    return { ok: false, error: `fetch_failed:${err.message}` };
  }
}

/**
 * Phase 3 — Fetch video posts from TikTok internal API.
 * Requires secUid obtained from resolveUsername().
 *
 * KNOWN BROKEN as of 2026-09 — same dead endpoint/ticket-guard issue as
 * fetchProfile() above; see its docstring for the full writeup. This one's
 * the actual functional loss (no video list = nothing to download).
 */
async function fetchPosts(secUid, options = {}) {
  if (!secUid) return { ok: false, error: 'secUid_required' };

  const count = options.count || 20;
  const cursor = options.cursor || 0;

  try {
    const deviceId = randomDeviceId();
    const url = `${API_BASE}/aweme/v1/aweme/post/?device_id=${deviceId}&version_code=34.0.0&language=en&app_name=musically_go&channel=googleplay&build_number=34.0.0&aid=1233&os=android&iid=${randomDeviceId()}`;

    const { data } = await http.post(
      url,
      { user_id: secUid, count, cursor, pull_type: 2 },
      { headers: API_HEADERS, timeout: 15000 },
    );

    if (data.status_code === 0 && Array.isArray(data.aweme_list)) {
      const videos = data.aweme_list.map((item) => {
        const video = item.video || {};
        const author = item.author || {};
        const stats = item.statistics || {};

        const playUrl =
          video.play_addr?.url_list?.[0] ||
          video.play_addr?.url_list?.[1] ||
          video.download_addr?.url_list?.[0] ||
          null;

        return {
          id: item.aweme_id,
          desc: item.desc || '',
          createTime: item.create_time,
          duration: item.duration,
          videoUrl: playUrl,
          cover: video.cover?.url_list?.[0] || video.origin_cover?.url_list?.[0] || null,
          width: video.width,
          height: video.height,
          author: {
            uid: author.uid,
            uniqueId: author.uniqueId,
            nickname: author.nickname,
            avatar: author.avatarLarger || author.avatarMedium || author.avatarThumb,
          },
          stats: {
            playCount: stats.play_count || 0,
            likeCount: stats.digg_count || 0,
            commentCount: stats.comment_count || 0,
            shareCount: stats.share_count || 0,
          },
          music: normalizeMusic(item.music),
        };
      });

      return {
        ok: true,
        videos,
        hasMore: data.has_more === 1 || data.has_more === true,
        cursor: data.cursor != null ? data.cursor : cursor + count,
      };
    }

    return {
      ok: false,
      error: `api_error:${data.status_code}`,
      raw: data,
    };
  } catch (err) {
    return { ok: false, error: `fetch_failed:${err.message}` };
  }
}

/**
 * GET against the paid tikwmapi.com API. Every call is one billed quota unit,
 * so each one is logged (endpoint, params, why it was made, outcome) to let the
 * provider's usage dashboard be checked against Rollcall's own record. The key
 * travels only in the header and is never logged.
 */
async function tikwmApiGet(endpoint, params, reason) {
  const started = Date.now();
  let outcome = 'ok';
  try {
    const response = await http.get(`${config.TIKWM_API_BASE_URL}${endpoint}`, {
      params,
      headers: { 'x-tikwmapi-key': config.TIKWM_API_KEY },
      timeout: 15000,
    });
    if (response.data?.code !== 0) outcome = `api_error:${response.data?.code}`;
    return response;
  } catch (err) {
    outcome = err.response?.status ? `http_${err.response.status}` : 'fetch_failed';
    throw err;
  } finally {
    const query = Object.entries(params)
      .map(([key, value]) => `${key}=${value}`)
      .join(' ');
    logger.info(
      `tikwmapi ${endpoint} ${query} reason=${reason || 'unspecified'} -> ${outcome} (${Date.now() - started}ms)`,
    );
  }
}

/**
 * Real replacement for fetchPosts() above, plugging the "no video list"
 * gap via the paid tikwmapi.com API (https://tikwmapi.com/docs.html —
 * `GET /user/posts`) instead of TikTok's dead internal one. Keyed by
 * `unique_id` (the plain @handle), not secUid — a different identifier
 * than fetchPosts() takes, since this is a different provider.
 *
 * Deliberately NOT wired into fetchPosts()/resolveVideo()'s "TikTok API"
 * strategy (lib/tiktokClient.js) — that path runs on every single-video
 * resolve/download, and this API is metered on a free tier (~1000
 * req/month as of writing, see config.js). Only getProfileWithPosts()
 * below calls this, which is one call per POST /tiktok/download-profile —
 * a user-triggered, low-frequency action, not a per-download cost.
 *
 * The response already carries a direct, no-watermark CDN URL per video
 * (`play`) — unlike fetchPosts() above, nothing needs a second resolve
 * hop through the free TikWM endpoint for the video URL itself. Callers
 * downstream (tiktokRoutes.js's /download-profile) still resolve each
 * video's canonical share URL through tiktokDownload.downloadMedia() as
 * before, which does its own (free) TikWM lookup — so `play` here is
 * mostly informational, but mapped through in case a future caller wants
 * to skip that second hop.
 *
 * Confirmed live (2026-09-09): one call = one unit against the account's
 * quota (dashboard's used_quota went 6 -> 7 for exactly one call here),
 * regardless of how many videos came back — but tikwmapi.com does NOT
 * strictly honor a low `count`: a `count: 1` request still came back with
 * 4 videos in that same test. Good for quota economy (more data per unit
 * spent), but don't rely on `count` as a hard cap on response size the way
 * DOWNLOAD_PROFILE_MAX_LIMIT in tiktokRoutes.js might imply — the route's
 * own loop downloads whatever the API actually returned, not a re-sliced
 * `limit` items.
 *
 * Single page only — walking `cursor`/`hasMore` across multiple calls (each
 * its own billed unit) is fetchAllPostsViaTikwmApi()'s job, below.
 */
async function fetchPostsViaTikwmApi(username, options = {}) {
  if (!config.TIKWM_API_KEY) return { ok: false, error: 'tikwm_api_key_not_configured' };
  if (!username) return { ok: false, error: 'username_required' };

  const count = options.count || 20;
  const cursor = options.cursor || 0;

  try {
    const { data } = await tikwmApiGet(
      '/user/posts',
      { unique_id: username, count, cursor },
      options.reason,
    );

    if (data.code !== 0 || !Array.isArray(data.data?.videos)) {
      return { ok: false, error: `api_error:${data.code}:${data.msg}`, raw: data };
    }

    const videos = data.data.videos.map((item) => ({
      id: item.video_id,
      desc: item.title || '',
      createTime: item.create_time,
      duration: item.duration,
      videoUrl: item.play || null,
      cover: item.cover || item.origin_cover || null,
      author: {
        uid: item.author?.id,
        uniqueId: item.author?.unique_id,
        nickname: item.author?.nickname,
        avatar: item.author?.avatar || null,
      },
      stats: {
        playCount: item.play_count || 0,
        likeCount: item.digg_count || 0,
        commentCount: item.comment_count || 0,
        shareCount: item.share_count || 0,
      },
      music: normalizeMusic(item.music_info),
    }));

    return {
      ok: true,
      videos,
      hasMore: Boolean(data.data.hasMore),
      cursor: data.data.cursor != null ? data.data.cursor : cursor + count,
    };
  } catch (err) {
    if (err.response?.status === 429)
      return {
        ok: false,
        error: 'rate_limited',
        retryAfter: err.response.headers?.['retry-after'],
      };
    return { ok: false, error: `fetch_failed:${err.message}` };
  }
}

// Safety cap on how many fetchPostsViaTikwmApi() pages
// fetchAllPostsViaTikwmApi() below will walk for one profile download,
// regardless of how large `target` is — each page is its own billed tikwm
// quota unit (see fetchPostsViaTikwmApi's docstring), so this bounds worst-
// case spend per download-profile click rather than trusting hasMore/cursor
// to behave forever. 10 pages covered the 88-video account this was written
// against with room to spare (tikwm returned ~15-35 videos/page there).
const TIKWM_MAX_PAGES = 10;
// Matches tiktokRoutes.js's DOWNLOAD_PROFILE_MAX_LIMIT, the cap the metered listing was sized for.
const TIKWM_LISTING_MAX_POSTS = 300;

/**
 * Walks fetchPostsViaTikwmApi()'s cursor/hasMore across multiple calls to
 * collect up to `options.count` videos total, instead of truncating at
 * whatever the first page happens to return (that page's own `count` is
 * only advisory — see fetchPostsViaTikwmApi's docstring — so a single call
 * can't be relied on to reach a large target on its own). This is what
 * getProfileWithPosts() actually calls; fetchPostsViaTikwmApi() itself stays
 * single-page for callers that want exactly that.
 *
 * Stops when: `target` videos collected, the API reports hasMore:false, a
 * page comes back with nothing new (duplicates only — treated the same as
 * hasMore:false rather than spinning), a page fails outright (returns
 * whatever was collected so far, or the failure itself if nothing was), or
 * TIKWM_MAX_PAGES is hit.
 */
async function fetchAllPostsViaTikwmApi(username, options = {}) {
  if (!config.TIKWM_API_KEY) return { ok: false, error: 'tikwm_api_key_not_configured' };
  if (!username) return { ok: false, error: 'username_required' };

  const target = options.count || 20;
  // Scaled to `target` rather than a flat 20 — TIKWM_MAX_PAGES * pageSize
  // is the hard ceiling on what this can ever return, so a flat default
  // silently capped large targets below TIKWM_MAX_PAGES pages (e.g.
  // /download-profile's 300-video max could never clear 200 at a fixed
  // pageSize of 20). Still floored at 20 so small targets don't request
  // needlessly tiny pages.
  const pageSize = options.pageSize || Math.max(20, Math.ceil(target / TIKWM_MAX_PAGES));

  const videos = [];
  const seenIds = new Set();
  let cursor = options.cursor || 0;
  let hasMore = true;
  let lastError = null;

  for (let page = 0; hasMore && videos.length < target && page < TIKWM_MAX_PAGES; page++) {
    const result = await fetchPostsViaTikwmApi(username, {
      count: pageSize,
      cursor,
      reason: options.reason,
    });
    if (!result.ok) {
      if (options.strict) return result;
      lastError = result.error;
      break;
    }

    let addedNew = false;
    for (const video of result.videos) {
      if (seenIds.has(video.id)) continue;
      seenIds.add(video.id);
      videos.push(video);
      addedNew = true;
    }

    hasMore = result.hasMore;
    cursor = result.cursor;
    if (!addedNew) break; // page was pure duplicates — same dead end as hasMore:false
  }

  if (videos.length === 0 && lastError) {
    return { ok: false, error: lastError };
  }
  return { ok: true, videos: videos.slice(0, target), hasMore, cursor };
}

/**
 * Following-list source for the sidebar's Following tab (GET
 * /tiktok/following) — the paid tikwmapi.com API's `GET /user/following`.
 *
 * Confirmed live (2026-09-09) against three real accounts, and it does NOT
 * match the docs.html summary this was originally built from:
 *   - Takes `user_id`, NOT `unique_id` — `{unique_id: 'someuser'}` alone
 *     comes back `code:-1 "'user_id' is required."`. There's no username
 *     path into this endpoint at all, unlike fetchPostsViaTikwmApi()'s
 *     `/user/posts` above. So this always spends a *second* quota unit on
 *     `GET /user/info` first, just to resolve @handle -> numeric id.
 *   - The user array comes back as `data.followings`, not `data.users`.
 *   - `cursor` is a no-op — passing 0 vs. 3 against the same account
 *     returned the identical first page both times. `count` **is** honored
 *     as a real cap (unlike /user/posts's count, which is only advisory) —
 *     confirmed count:80 returned all 80 of a 80-following account in one
 *     shot. So pagination here can't be a cursor walk; the caller (GET
 *     /following below) re-requests with a bigger `count` each time
 *     instead, and this function has no cursor param as a result.
 *   - Also observed: a followed account can hide their following list
 *     independent of `privateAccount` (mrbeast: privateAccount:false, still
 *     `code:-1 "Profile user is hiding following list."`) — surfaces as
 *     the normal api_error below, nothing special-cased for it.
 */
async function fetchFollowingViaTikwmApi(username, options = {}) {
  if (!config.TIKWM_API_KEY) return { ok: false, error: 'tikwm_api_key_not_configured' };
  if (!username) return { ok: false, error: 'username_required' };

  const count = options.count || 30;

  try {
    const { data: infoData } = await tikwmApiGet(
      '/user/info',
      { unique_id: username },
      'following',
    );
    if (infoData.code !== 0) {
      return {
        ok: false,
        error: `api_error:${infoData.code}:${infoData.msg}`,
        raw: infoData,
      };
    }
    const userId = infoData.data?.user?.id;
    if (!userId) {
      // code:0 but no id — a malformed/unexpected success shape, not
      // the provider's own error path, so it gets its own error
      // instead of a misleading "api_error:0:success".
      return { ok: false, error: 'user_id_not_found', raw: infoData };
    }

    const { data } = await tikwmApiGet(
      '/user/following',
      { user_id: userId, count, cursor: 0 },
      'following',
    );

    if (data.code !== 0 || !Array.isArray(data.data?.followings)) {
      return { ok: false, error: `api_error:${data.code}:${data.msg}`, raw: data };
    }

    const users = data.data.followings.map((item) => ({
      uid: item.id,
      uniqueId: item.unique_id,
      secUid: item.sec_uid,
      nickname: item.nickname,
      avatar: item.avatar || null,
    }));

    // The owner's own count lets history tell a complete list from an empty or short answer.
    const followingCount = Number(infoData.data?.stats?.followingCount);
    return {
      ok: true,
      users,
      ownerUid: String(userId),
      ...(Number.isFinite(followingCount) ? { followingCount } : {}),
      ...(data.data.hasMore == null ? { incomplete: true } : {}),
      hasMore: Boolean(data.data.hasMore),
      total: data.data.total,
    };
  } catch (err) {
    return { ok: false, error: `fetch_failed:${err.message}` };
  }
}

/**
 * Phase 1+2+3 convenience — resolve a username then fetch profile + posts.
 */
async function getProfileWithPosts(username, options = {}) {
  if (config.TIKTOK_YTDLP_PATH) {
    const handle = normaliseUsername(username);
    if (!handle) return { ok: false, error: 'username_required' };
    const [profile, posts] = await Promise.all([
      resolveUsername(handle),
      tiktokDirect.listPosts(handle, options.count),
    ]);
    // The metered listing stays the fallback when yt-dlp is blocked or its extractor breaks.
    // Scheduled (strict) listings back off on a rate limit instead.
    if (!posts.ok && !(options.strict && posts.error === 'rate_limited') && config.TIKWM_API_KEY) {
      // Deep yt-dlp limits must not turn into a deeper metered listing.
      const tikwmOptions = {
        ...options,
        count: options.count && Math.min(options.count, TIKWM_LISTING_MAX_POSTS),
        reason: `ytdlp_failed:${posts.error}`,
      };
      return profile.ok ? getProfileWithTikwmPosts(profile, username, tikwmOptions) : profile;
    }
    // Same contract as the metered path: a resolved profile is still ok with errors.posts set.
    const ok = profile.ok || posts.ok;
    return {
      ok,
      profile: profile.ok ? profile : { uniqueId: handle },
      videos: posts.ok ? posts.videos : [],
      errors: { profile: profile.ok ? null : profile.error, posts: posts.ok ? null : posts.error },
      ...(!ok ? { error: profile.error === 'user_not_found' ? profile.error : posts.error } : {}),
    };
  }

  const resolved = await resolveUsername(username);
  if (!resolved.ok) return resolved;
  return getProfileWithTikwmPosts(resolved, username, { ...options, reason: 'no_ytdlp' });
}

async function getProfileWithTikwmPosts(resolved, username, options) {
  // resolved.uniqueId is TikTok's own canonical-cased handle (falls back
  // to the raw input if resolveUsername somehow didn't carry one) — the
  // paid API is keyed by @handle, not secUid, so this can't reuse
  // resolved.secUid the way fetchProfile() does.
  const [profileResult, postsResult] = await Promise.all([
    fetchProfile(resolved.secUid, options),
    fetchAllPostsViaTikwmApi(resolved.uniqueId || username, options),
  ]);

  const errors = {
    profile: profileResult.ok ? null : profileResult.error,
    posts: postsResult.ok ? null : postsResult.error,
  };
  const ok = profileResult.ok || postsResult.ok;

  return {
    ok,
    profile: {
      ...resolved,
      ...(profileResult.ok ? profileResult.profile : {}),
    },
    videos: postsResult.ok ? postsResult.videos : [],
    ...(postsResult.retryAfter ? { retryAfter: postsResult.retryAfter } : {}),
    errors,
    ...(!ok
      ? {
          error: errors.profile || errors.posts || 'profile_and_posts_fetch_failed',
        }
      : {}),
  };
}

/**
 * Simple alias: resolve username only (no API calls).
 */
async function getProfile(username) {
  return resolveUsername(username);
}

module.exports = {
  normaliseUsername,
  resolveUsername,
  fetchProfile,
  fetchPosts,
  fetchPostsViaTikwmApi,
  fetchAllPostsViaTikwmApi,
  fetchFollowingViaTikwmApi,
  getProfileWithPosts,
  getProfile,
  closeBrowser,
};
