'use strict';
/* exported getStoredToken, setStoredToken, clearStoredToken, fetchJson, resyncStoredToken, formatCount, formatDate, renderMediaCardMeta, extractHashtags, wireHoverPlay, wireSidebarToggle, formatBytes, refreshStorageStats, buildMediaThumbEl, buildMediaCard, gridThumbUrl, isTypingTarget, showToast, updateSidebarJobsIndicator, closeMobileSidebarDrawer, readBrowseContext, writeBrowseContext, renderGridSkeleton, clearGridSkeleton, partitionBatchDeleteResult */

// Shared auth/fetch helpers used by both app.js (persons/media grid) and
// person.js (single-person detail page) — kept in one place so the token
// storage/cookie-sync/401-prompt behavior can't drift between the two pages.
// Loaded as a plain <script> before app.js/person.js (see index.html and
// person.html) — these are consumed as implicit globals, not exports.

function getStoredToken() {
  try {
    return localStorage.getItem('indexerToken') || '';
  } catch {
    return '';
  }
}

function getCookieValue(name) {
  const prefix = `${name}=`;
  const part = document.cookie
    .split(';')
    .map((value) => value.trim())
    .find((value) => value.startsWith(prefix));
  if (!part) return '';
  try {
    return decodeURIComponent(part.slice(prefix.length));
  } catch {
    return '';
  }
}

function setStoredToken(token) {
  try {
    localStorage.setItem('indexerToken', token);
  } catch {
    // ignore — token just won't persist across reloads
  }
  // fetch() calls attach X-Indexer-Token themselves, but plain <img>/
  // <video src> requests can't carry a custom header — a same-origin
  // cookie is what lets those authenticate too. Never put the token in a
  // query string (it'd end up in logs/history); SameSite=Strict keeps it
  // off cross-site requests. No Secure flag: this server is plain HTTP by
  // design (Tailscale is the trust boundary, not TLS — see server.js).
  try {
    document.cookie = `indexer_token=${encodeURIComponent(token)}; path=/; SameSite=Strict`;
  } catch {
    // ignore — img/video previews just won't authenticate
  }
}

// Drops both copies of the token: the localStorage value fetchJson() sends and
// the cookie that authenticates <img>/<video> requests.
function clearStoredToken() {
  try {
    localStorage.removeItem('indexerToken');
  } catch {
    // ignore — the cookie below is still cleared
  }
  document.cookie = 'indexer_token=; path=/; SameSite=Strict; Max-Age=0';
}

async function fetchJson(url, options = {}, retrying = false) {
  const headers = { ...(options.headers || {}) };
  const token = getStoredToken();
  if (token) headers['X-Indexer-Token'] = token;
  if (!['GET', 'HEAD', 'OPTIONS'].includes((options.method || 'GET').toUpperCase())) {
    const csrf = getCookieValue('rollcall_csrf');
    if (csrf) headers['X-Rollcall-CSRF'] = csrf;
  }

  const res = await fetch(url, { ...options, headers, credentials: 'same-origin' });

  if (res.status === 401 && !retrying) {
    if (typeof window.showAuthDialog === 'function') {
      const browserAuthenticated = await window.showAuthDialog();
      if (browserAuthenticated) return fetchJson(url, options, true);
      if (browserAuthenticated === null) {
        const entered = prompt('Indexer requires an auth token (X-Indexer-Token). Enter it:');
        if (entered) {
          setStoredToken(entered);
          return fetchJson(url, options, true);
        }
      }
    } else {
      const entered = prompt('Indexer requires an auth token (X-Indexer-Token). Enter it:');
      if (entered) {
        setStoredToken(entered);
        return fetchJson(url, options, true);
      }
    }
  }

  let body = null;
  try {
    body = await res.json();
  } catch {
    // no body
  }
  if (!res.ok) {
    throw new Error(body?.error || `HTTP ${res.status}`);
  }
  return body;
}

// DELETE /api/media/batch is deliberately partial-success: one bad file must
// not roll successful deletions back. Consumers need the exact partition so
// failed files remain visible/selected instead of being reported as gone.
function partitionBatchDeleteResult(result, requestedUrls) {
  if (!Array.isArray(result?.results)) {
    return result?.deleted === requestedUrls.length
      ? { deletedUrls: [...requestedUrls], failedUrls: [] }
      : { deletedUrls: [], failedUrls: [...requestedUrls] };
  }
  const byUrl = new Map(result.results.map((item) => [item.url, item]));
  const deletedUrls = [];
  const failedUrls = [];
  for (const url of requestedUrls) {
    if (byUrl.get(url)?.ok) deletedUrls.push(url);
    else failedUrls.push(url);
  }
  return { deletedUrls, failedUrls };
}

// Re-syncs the auth cookie from a token saved in an earlier session, before
// any face-crop/media <img>/<video> tags render — otherwise they'd 401
// silently (broken thumbnails) until the next prompt. Call once at the top
// of each page's init.
function resyncStoredToken() {
  const savedToken = getStoredToken();
  if (savedToken) setStoredToken(savedToken);
}

// Shared by app.js/person.js's sidebar footer — same physical element on
// both pages (see wireSidebarToggle above). Call once at the top of each
// page's init, same as resyncStoredToken.
async function refreshStorageStats() {
  const sidebarStorageEl = document.getElementById('sidebar-storage');
  if (!sidebarStorageEl) return;
  try {
    const stats = await fetchJson('/api/media/storage-stats');
    sidebarStorageEl.textContent = `Media: ${formatBytes(stats.mediaBytes)}`;
  } catch {
    sidebarStorageEl.textContent = 'Media: unknown';
  }
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '?';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`;
}

// Shared by app.js/person.js's media-card rendering (likes/plays/shares/
// comments, and the post date) — kept here rather than duplicated in both.
function formatCount(n) {
  if (typeof n !== 'number' || !Number.isFinite(n)) return null;
  if (n < 1000) return String(n);
  if (n < 1000000) return `${(n / 1000).toFixed(n < 10000 ? 1 : 0)}K`;
  return `${(n / 1000000).toFixed(n < 10000000 ? 1 : 0)}M`;
}

function formatDate(unixSeconds) {
  if (typeof unixSeconds !== 'number' || !Number.isFinite(unixSeconds)) return null;
  try {
    return new Date(unixSeconds * 1000).toLocaleDateString(undefined, {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
    });
  } catch {
    return null;
  }
}

// \p{L}\p{N}_ (Unicode letter/number + underscore) rather than \w, so an
// accented or non-Latin hashtag (#café, #東京) comes back intact instead of
// truncated at the first non-ASCII character. Deduped, original order kept.
function extractHashtags(description) {
  if (!description) return [];
  return Array.from(new Set(description.match(/#[\p{L}\p{N}_]+/gu) || []));
}

// Cross-page browse state. Kept in sessionStorage because this is navigation
// context, not a durable user preference: a fresh browser session should start
// at the normal defaults, while opening a person and coming back should feel
// like returning to the same grid rather than starting over.
const BROWSE_CONTEXT_KEY = 'rollcall-browse-context-v1';

function readBrowseContext() {
  try {
    const parsed = JSON.parse(sessionStorage.getItem(BROWSE_CONTEXT_KEY) || '{}');
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function writeBrowseContext(patch) {
  const next = { ...readBrowseContext(), ...patch };
  try {
    sessionStorage.setItem(BROWSE_CONTEXT_KEY, JSON.stringify(next));
  } catch {
    // Storage may be disabled. Navigation still works, just without restore.
  }
  return next;
}

function renderGridSkeleton(container, count = 8) {
  if (!container) return;
  container.innerHTML = '';
  container.setAttribute('aria-busy', 'true');
  for (let i = 0; i < count; i++) {
    const card = document.createElement('div');
    card.className = 'media-card skeleton-card';
    card.setAttribute('aria-hidden', 'true');
    const thumb = document.createElement('div');
    thumb.className = 'skeleton-block skeleton-thumb';
    const line = document.createElement('div');
    line.className = 'skeleton-block skeleton-line';
    card.append(thumb, line);
    container.appendChild(card);
  }
}

function clearGridSkeleton(container) {
  if (!container) return;
  for (const card of container.querySelectorAll('.skeleton-card')) card.remove();
}

// Identical between app.js's media grid and person.js's per-person grid
// (only the badge above it differs, which each page still renders itself)
// — author (+avatar), stats, post date, caption, hashtags. All of it is
// optional: files with no captured metadata (predates this feature, or
// wasn't downloaded via /tiktok/download) render nothing here, no empty
// gaps. `onTagClick(tag)`, if given, is what makes a hashtag chip clickable
// — both pages pass one; the filter it triggers runs server-side (see
// setTagFilter() in each page's own script), so it applies across all of
// that page's matching files, not just whatever's currently loaded.
// Handle → person id lookup for renderMediaCardMeta's author link below.
// A person's name defaults to the TikTok @handle their cluster traces back
// to (see faceIndexer.js's rebuildPersons), so matching the file's handle
// against /api/media/persons-names (id+name only, already used elsewhere
// for this exact kind of lightweight lookup) finds "the person this
// account's videos are of" without any new backend endpoint. Renaming that
// person breaks the match — falls back to the plain TikTok link, same as
// no match at all. Fetched once and cached; persons-names doesn't change
// mid-visit often enough to justify refetching per card.
let personsByHandlePromise = null;
function getPersonIdByHandle(handle) {
  if (!personsByHandlePromise) {
    personsByHandlePromise = fetchJson('/api/media/persons-names')
      .then((data) => {
        const map = new Map();
        for (const p of data.persons || []) {
          if (p.name) map.set(p.name.toLowerCase(), p.id);
        }
        return map;
      })
      .catch(() => new Map());
  }
  return personsByHandlePromise.then((map) => map.get(handle.toLowerCase()) || null);
}

function renderMediaCardMeta(file, onTagClick) {
  const frag = document.createDocumentFragment();

  if (file.author && (file.author.name || file.author.handle)) {
    const row = document.createElement('div');
    row.className = 'media-author';
    if (file.author.avatarUrl) {
      const avatar = document.createElement('img');
      avatar.className = 'media-author-avatar';
      avatar.src = file.author.avatarUrl;
      avatar.alt = '';
      avatar.loading = 'lazy';
      row.appendChild(avatar);
    }
    const handle = file.author.handle;
    const label = document.createElement(handle ? 'a' : 'span');
    label.textContent = handle || file.author.name;
    label.title = [file.author.name, handle].filter(Boolean).join(' · ');
    if (handle) {
      label.href = `https://www.tiktok.com/${handle.startsWith('@') ? handle : `@${handle}`}`;
      label.target = '_blank';
      label.rel = 'noopener noreferrer';
      // Sits inside a media-card whose thumbnail opens the lightbox on
      // click — without this the link's own navigation would fire
      // alongside (or get swallowed by) whatever the card's other
      // handlers do with the click.
      label.addEventListener('click', (e) => e.stopPropagation());
      // Swap in the person page once/if the lookup resolves — cheap
      // enough to just always try, and leaves the TikTok link as the
      // fallback for the (common) case of no matching person. Keeps
      // target="_blank"/rel from the external fallback above — this
      // card is one of many in a scrolled grid, so navigating away in
      // the same tab loses that scroll position.
      getPersonIdByHandle(handle).then((personId) => {
        if (!personId) return;
        label.href =
          document.documentElement.dataset.rollcallSvelte === 'true'
            ? `/person/${encodeURIComponent(personId)}`
            : `/person.html?id=${encodeURIComponent(personId)}`;
      });
    }
    row.appendChild(label);
    frag.appendChild(row);
  }

  const statEntries = file.stats
    ? [
        ['❤', file.stats.likes],
        ['💬', file.stats.comments],
        ['🔁', file.stats.shares],
        ['▶', file.stats.plays],
      ].filter(([, n]) => formatCount(n) !== null)
    : [];
  if (statEntries.length) {
    const row = document.createElement('div');
    row.className = 'media-stats';
    row.textContent = statEntries.map(([icon, n]) => `${icon} ${formatCount(n)}`).join('  ');
    frag.appendChild(row);
  }

  // Hashtags render as chips below, so the visible caption drops them
  // rather than printing each tag twice; the tooltip keeps the original.
  const caption = (file.description || '')
    .replace(/#[\p{L}\p{N}_]+/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (caption) {
    const desc = document.createElement('div');
    desc.className = 'media-description';
    desc.textContent = caption;
    desc.title = file.description;
    frag.appendChild(desc);
  }

  const tags = extractHashtags(file.description);
  if (tags.length) {
    const row = document.createElement('div');
    row.className = 'media-tags';
    for (const tag of tags) {
      const chip = document.createElement(onTagClick ? 'button' : 'span');
      chip.className = 'tag-chip';
      chip.textContent = tag;
      chip.title = tag; // full text on hover — .tag-chip truncates long tags
      if (onTagClick) {
        chip.type = 'button';
        // Same reasoning as the author link above — this sits inside
        // a card whose thumbnail opens the lightbox on click.
        chip.addEventListener('click', (e) => {
          e.stopPropagation();
          onTagClick(tag);
        });
      }
      row.appendChild(chip);
    }
    frag.appendChild(row);
  }

  const dateLabel = formatDate(file.createdAt);
  if (dateLabel) {
    const date = document.createElement('div');
    date.className = 'media-date';
    date.textContent = dateLabel;
    frag.appendChild(date);
  }

  return frag;
}

// Play-on-hover for a media-card's inline preview <video> (shared by
// app.js/person.js's renderMediaCard) — hover isn't a "user gesture"
// browsers accept for unmuted autoplay (only a real click/tap counts, per
// the HTML autoplay-policy spec), so previews always start muted. The
// lightbox remains the place for intentional playback with sound controls.
// No-op on touch devices — nothing calls mouseenter there, so this never
// interferes with the existing tap-to-open-lightbox behavior.
function wireHoverPlay(video) {
  // A fast hover-then-leave can let play() settle after mouseleave already
  // ran. Bump this on every mouseenter/mouseleave so stale playback cannot
  // restart on a card the user is no longer hovering.
  let hoverToken = 0;

  video.addEventListener('mouseenter', () => {
    // Unrequested motion on nothing more than a mouse passing over a
    // grid of cards is exactly what prefers-reduced-motion exists to
    // opt out of — leave the poster frame showing; the video is still
    // reachable (and playable) by actually opening it in the lightbox.
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
    const token = ++hoverToken;
    video.muted = true;
    video
      .play()
      .then(() => {
        if (token !== hoverToken) video.pause();
      })
      .catch(() => {
        // Rejected (e.g. mid-navigation, source not ready yet) — leave the
        // poster frame showing, nothing to do.
      });
  });
  video.addEventListener('mouseleave', () => {
    hoverToken++; // invalidate any in-flight play() from this hover
    video.pause();
    video.currentTime = 0;
    video.muted = true; // reset so the next hover attempts sound again
  });
}

// /api/media/thumb/<rel> (lib/thumbnailer.js) generates-and-caches a resized
// grid thumbnail on first request, redirecting to the cached file after —
// same rel/percent-encoding as /media-files/<rel>, so this is a plain
// prefix swap. Only for the grid card's own <img>/<video poster>: <video
// src> still needs the real file to play, and the lightbox's full-size view
// (lightbox.js) intentionally keeps using file.coverUrl/the original file.
function gridThumbUrl(fileUrl) {
  return fileUrl.replace(/^\/media-files\//, '/api/media/thumb/');
}

// Builds the <img>/<video> thumbnail element shared by every media-card
// grid (app.js's Photos + Favorites tabs, person.js's per-person grid) —
// only the thumb source and video's poster/hover-play wiring live here;
// each caller still builds its own surrounding .media-thumb wrapper and
// click/selection handlers, which differ per grid.
function buildMediaThumbEl(file) {
  if (file.type === 'video') {
    const video = document.createElement('video');
    video.src = file.url;
    video.preload = 'metadata';
    video.muted = true;
    video.playsInline = true; // otherwise iOS Safari hijacks hover-play into fullscreen
    video.poster = gridThumbUrl(file.url);
    wireHoverPlay(video);
    return video;
  }
  const img = document.createElement('img');
  img.src = gridThumbUrl(file.url);
  img.alt = file.url;
  img.loading = 'lazy';
  return img;
}

// Shared card shell for the Library, Favorites, and person-detail grids.
// Page scripts still own their data and actions; this function owns the DOM
// anatomy and state semantics so the same file no longer changes shape or
// accessibility behavior depending on which grid rendered it.
function buildMediaCard(file, options = {}) {
  const card = document.createElement('article');
  card.className = 'media-card';
  card.dataset.url = file.url;

  // Wraps the thumb (and, in select mode, the checkbox) so the checkbox
  // can be positioned over the thumbnail via CSS without being a DOM
  // descendant of it — thumb carries role="button", and a nested native
  // control there is invisible to the accessibility tree.
  const thumbWrap = document.createElement('div');
  thumbWrap.className = 'media-thumb-wrap';

  const thumb = document.createElement('div');
  thumb.className = file.type === 'video' ? 'media-thumb is-video' : 'media-thumb';
  if (file.vaultLocked) thumb.classList.add('is-vault-locked');
  thumb.tabIndex = 0;
  thumb.setAttribute('role', 'button');
  const filename = decodeURIComponent(file.url.split('/').pop() || file.url);
  const selection = options.selection || null;
  const openLabel = file.vaultLocked
    ? `Vault locked. Unlock the Vault to view ${filename}`
    : `Open ${file.type === 'video' ? 'video' : 'image'} ${filename}`;
  thumb.setAttribute(
    'aria-label',
    selection && selection.enabled ? selection.label || `Select ${filename}` : openLabel,
  );

  let checkbox = null;
  // article has no ARIA-supported selected state, so the checkbox's own
  // native checked/label is the source of truth for selection, not an
  // aria-selected attribute on the card.
  const syncSelection = (selected) => {
    card.classList.toggle('selected', selected);
    if (checkbox) checkbox.checked = selected;
  };
  const activateThumb = () => {
    if (file.vaultLocked && !(selection && selection.enabled)) {
      showToast(
        'Vault locked. Unlock it from the Vault tab, then reload this page to view the media.',
      );
    } else if (selection && selection.enabled) {
      syncSelection(Boolean(selection.onToggle(file)));
    } else if (options.onOpen) {
      options.onOpen(file);
    }
  };

  if (selection && selection.enabled) {
    checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.className = 'media-select-checkbox';
    checkbox.setAttribute('aria-label', selection.label || `Select ${filename}`);
    checkbox.addEventListener('click', (event) => event.stopPropagation());
    checkbox.addEventListener('change', () => {
      syncSelection(Boolean(selection.onToggle(file)));
    });
    thumbWrap.appendChild(checkbox);
    syncSelection(Boolean(selection.isSelected(file)));
  }

  if (file.vaultLocked) {
    const lockedMessage = document.createElement('span');
    lockedMessage.className = 'media-locked-message';
    lockedMessage.textContent = 'Vault locked';
    thumb.appendChild(lockedMessage);
  } else {
    thumb.appendChild(buildMediaThumbEl(file));
  }
  thumb.addEventListener('click', activateThumb);
  thumb.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    activateThumb();
  });
  thumbWrap.appendChild(thumb);
  card.appendChild(thumbWrap);

  const actions = document.createElement('div');
  actions.className = 'media-card-actions';
  if (options.favorite) {
    const favBtn = document.createElement('button');
    favBtn.className = 'fav-btn';
    favBtn.type = 'button';
    const syncFavorite = () => {
      const favorited = Boolean(options.favorite.isFavorite(file));
      favBtn.textContent = favorited ? '★' : '☆';
      favBtn.title = favorited ? 'Remove from favorites' : 'Add to favorites';
      favBtn.setAttribute('aria-label', favBtn.title);
      favBtn.setAttribute('aria-pressed', String(favorited));
    };
    syncFavorite();
    favBtn.addEventListener('click', async (event) => {
      event.stopPropagation();
      favBtn.disabled = true;
      try {
        await options.favorite.onToggle(file);
        syncFavorite();
      } finally {
        favBtn.disabled = false;
      }
    });
    actions.appendChild(favBtn);
  }
  card.appendChild(actions);

  const metaWrap = document.createElement('div');
  metaWrap.className = 'media-card-meta';
  if (options.compactMetadata) {
    const summary = document.createElement('span');
    summary.textContent = `${file.type === 'video' ? 'Video' : 'Photo'} · ${formatDate(file.createdAt == null || file.createdAt === '' ? NaN : Number(file.createdAt)) || 'Undated'}`;
    metaWrap.appendChild(summary);
    if (file.description || file.author || file.stats) {
      const details = document.createElement('details');
      details.className = 'person-card-details';
      const toggle = document.createElement('summary');
      toggle.textContent = 'Details & tags';
      details.appendChild(toggle);
      details.appendChild(renderMediaCardMeta(file, options.onTagClick || null));
      metaWrap.appendChild(details);
    }
  } else {
    const metadata = renderMediaCardMeta(file, options.onTagClick || null);
    if (metadata.children.length) metaWrap.appendChild(metadata);
    else {
      metaWrap.classList.add('is-empty');
      metaWrap.textContent = file.type === 'video' ? 'Video' : 'Photo';
    }
  }
  card.appendChild(metaWrap);
  return card;
}

// Collapse/expand for the #sidebar nav (shared by index.html and
// Shared guard for page-level single-key shortcuts (app.js's '/', the
// Overview player's k/n/p/f) — a literal '/' or 'k' typed into a real text
// field must never be hijacked as a shortcut. Covers <input>/<textarea>,
// <select> (arrow-key-driven, same reasoning), and anything
// contenteditable; doesn't check <button>/<a> since those don't consume
// letter keys as text.
function isTypingTarget(el) {
  if (!el) return false;
  const tag = el.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  return Boolean(el.isContentEditable);
}

// person.html) — state persists across both pages via one localStorage
// key, since it's the same physical sidebar element on each.
//
// Below the 768px breakpoint (see app.css), the same toggle button drives a
// completely different mode: a full-width overlay drawer (.mobile-open)
// with a backdrop to dismiss it, rather than the desktop collapsed/expanded
// icon-rail-vs-full-width split — there's no room on a phone to just push
// page content aside the way the desktop expanded state does. 'collapsed'
// only means anything on desktop; it's explicitly cleared whenever the
// mobile branch runs so the two states can never both apply to the sidebar
// at once.
const SIDEBAR_MOBILE_QUERY = '(max-width: 768px)';

function wireSidebarToggle() {
  const sidebar = document.getElementById('sidebar');
  const sidebarToggle = document.getElementById('sidebar-toggle');
  const mainContent = document.getElementById('main-content');
  const backdrop = document.getElementById('sidebar-backdrop');
  if (!sidebar || !sidebarToggle || !mainContent) return;

  const isMobile = () => window.matchMedia(SIDEBAR_MOBILE_QUERY).matches;
  let collapsed = false; // desktop-only preference, persisted below

  function apply() {
    if (isMobile()) {
      sidebar.classList.remove('collapsed');
      mainContent.classList.remove('expanded');
      const open = sidebar.classList.contains('mobile-open');
      if (backdrop) backdrop.hidden = !open;
      sidebarToggle.textContent = open ? '×' : '☰';
      sidebarToggle.setAttribute('aria-label', open ? 'Close navigation' : 'Open navigation');
      sidebarToggle.setAttribute('aria-expanded', String(open));
    } else {
      sidebar.classList.remove('mobile-open');
      if (backdrop) backdrop.hidden = true;
      sidebar.classList.toggle('collapsed', collapsed);
      mainContent.classList.toggle('expanded', collapsed);
      sidebarToggle.textContent = collapsed ? '▶' : '◀';
    }
  }

  sidebarToggle.addEventListener('click', () => {
    if (isMobile()) {
      sidebar.classList.toggle('mobile-open');
    } else {
      collapsed = !collapsed;
      try {
        localStorage.setItem('sidebarCollapsed', String(collapsed));
      } catch {
        // Private browsing / storage disabled — the toggle still
        // works for this load, it just won't be remembered next time.
      }
    }
    apply();
  });

  backdrop?.addEventListener('click', closeMobileSidebarDrawer);

  // A resize crossing the breakpoint (rotating a device, resizing a
  // desktop browser window) shouldn't leave the drawer/backdrop stuck in
  // whichever mode was active a moment ago.
  window.addEventListener('resize', apply);

  try {
    collapsed = localStorage.getItem('sidebarCollapsed') === 'true';
  } catch {
    // localStorage unavailable — just start expanded (the default).
  }
  apply();
}

// Called after a same-page tab switch on index.html (app.js's sidebarItems
// click handler) so picking a destination from the mobile drawer actually
// shows it — without this, the drawer would stay open covering whatever
// tab was just selected underneath it. A no-op on desktop (the drawer
// classes/backdrop are never applied there) and harmless if the drawer
// wasn't open to begin with.
function closeMobileSidebarDrawer() {
  const sidebar = document.getElementById('sidebar');
  const backdrop = document.getElementById('sidebar-backdrop');
  const sidebarToggle = document.getElementById('sidebar-toggle');
  if (!sidebar) return;
  sidebar.classList.remove('mobile-open');
  if (backdrop) backdrop.hidden = true;
  if (sidebarToggle && window.matchMedia(SIDEBAR_MOBILE_QUERY).matches) {
    sidebarToggle.textContent = '▶';
  }
}

// Non-blocking replacement for alert() — a failed favorite/rename/delete/
// etc shouldn't freeze the whole page behind a native dialog the user has
// to click through before doing anything else. window.confirm() for
// destructive actions (delete/merge) is left as-is; a typed confirmation
// dialog is the one place blocking is actually the right call, since the
// user needs to stop and decide before anything happens, not just be told
// something already did (or didn't).
//
// Built once, lazily, like lightbox.js's/command-palette.js's own root —
// same pattern, appended to <body> on first use rather than requiring every
// page to have a container element of its own.
let toastContainer = null;

function ensureToastContainer() {
  if (toastContainer) return toastContainer;
  toastContainer = document.createElement('div');
  toastContainer.className = 'toast-container';
  document.body.appendChild(toastContainer);
  return toastContainer;
}

/**
 * `type` is 'error' (red, role="alert", 6s) or 'info' (default, role="status",
 * 4s) — errors get a little longer since they're usually the ones the user
 * actually needs to read before moving on, not just a passive confirmation.
 */
function showToast(message, type = 'info') {
  const container = ensureToastContainer();
  const toast = document.createElement('div');
  toast.className = type === 'error' ? 'toast toast-error' : 'toast';
  toast.setAttribute('role', type === 'error' ? 'alert' : 'status');
  const text = document.createElement('span');
  text.textContent = message;
  toast.appendChild(text);
  const dismiss = document.createElement('button');
  dismiss.type = 'button';
  dismiss.className = 'toast-dismiss';
  dismiss.setAttribute('aria-label', 'Dismiss');
  dismiss.textContent = '×';
  dismiss.addEventListener('click', () => toast.remove());
  toast.appendChild(dismiss);
  container.appendChild(toast);
  setTimeout(() => toast.remove(), type === 'error' ? 6000 : 4000);
}

// Indexing progress, visible from the sidebar regardless of which tab or
// page (index.html/person.html) is currently open — previously only
// visible on index.html's Library tab (its own status bar and Scan
// button), so an indexing run started from another tab, another browser
// session, or a cron-triggered download's own auto-index was invisible
// unless the user happened to already be looking at Library.
//
// A pure DOM update fed by the shared sidebar controller.
function updateSidebarJobsIndicator(status) {
  const el = document.getElementById('sidebar-jobs');
  if (!el) return;
  if (status && status.running) {
    el.hidden = false;
    el.textContent = `Indexing ${status.done}/${status.total}`;
  } else {
    el.hidden = true;
  }
}

// Shared by the library and person pages. Keep the control out of the way
// near the top of the document, then reveal it once returning to the top is
// meaningfully quicker than scrolling back by hand.
function wireBackToTop() {
  const button = document.getElementById('back-to-top');
  if (!button) return;

  function updateVisibility() {
    const scrollTop = window.scrollY || document.documentElement.scrollTop || 0;
    button.hidden = scrollTop < 400;
  }

  window.addEventListener('scroll', updateVisibility, { passive: true });
  button.addEventListener('click', () => {
    const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    window.scrollTo({ top: 0, behavior: reduceMotion ? 'auto' : 'smooth' });
  });
  updateVisibility();
}

wireBackToTop();
