'use strict';

/* global refreshUnknownPersons, mediaDateFilterSelect */

/* global mediaLoadMoreBtn, photoSearchInput, mediaViewSelect, mediaSortSelect, mediaDensitySelect */
/* global savedCollectionSelect, saveCollectionBtn, deleteCollectionBtn */
/* global mediaGrid, mediaEmptyState, mediaTagListEl, mediaTagFilterEl */
/* global mediaCoverageFilterEl, mediaDateIndicatorEl */
/* global mediaTypeFilterEl, mediaTypeSummaryEl */
/* global mediaSelectToggle, mediaBulkBarEl, mediaBulkCountEl */
/* global mediaBulkFavoriteBtn, mediaBulkVaultBtn, mediaBulkDeleteBtn */
/* global vaultLockScreen, mediaLibraryContent, vaultLockBtn */
/* global vaultUnlockForm, vaultUnlockPassword, vaultUnlockStatus */
/* global fetchJson, getStoredToken, getCookieValue, showToast, renderGridSkeleton, clearGridSkeleton */
/* global buildMediaCard, partitionBatchDeleteResult, openLightbox */
/* global PAGE_SIZE, activeTab, saveBrowseState */
/* global refreshCoverage, refreshFavMedia, refreshPersons */
/* global toggleFav, favoriteUrls, lightboxFavoriteOptions, deleteMediaFile */
/* global photoSearchTerm: writable, mediaView: writable, mediaSort: writable, mediaDensity: writable */
/* global mediaTagFilter: writable, mediaCoverageFilter: writable, mediaVaultFilter: writable */
/* global mediaTypeFilter: writable */
/* exported setTagFilterTo, renderMediaTypeFilterBar, renderMediaTypeSummary */
// setTagFilterTo has no caller inside this file — it exists only for
// command-palette.js's window.setTagFilterTo(), unlike switchTab/
// setTagFilter above it (also consumed externally, but not exclusively —
// this comment keeps eslint's no-unused-vars from flagging it).
// photoSearchTerm/mediaSort/mediaDensity/mediaTagFilter/mediaCoverageFilter
// are declared in app.js, not here — see the comment on their declaration
// there for why (restoreBrowseState()'s script-load-order requirement).

let mediaFiles = [];
let mediaOffset = 0;
let mediaTotal = 0;
let photoSearchDebounce = null;
let mediaTags = [];
let mediaTagsExpanded = false; // collapsed to MEDIA_TAG_COLLAPSE_LIMIT until toggled
let mediaSelectMode = false;
let mediaSelectedUrls = new Set();
let mediaRequestId = 0;
let savedCollections = [];

// A second, independent password gate scoped to the Vault tab only (see
// server.js's ROLLCALL_VAULT_PASSWORD_HASH) — vaultConfigured stays false
// (the default) for hosts that never set it up, in which case none of the
// checks below ever trigger and the Vault tab behaves exactly as before.
let vaultConfigured = false;
let vaultUnlocked = false;

async function refreshVaultStatus() {
  try {
    const status = await fetchJson('/api/vault/status');
    vaultConfigured = Boolean(status.configured);
    vaultUnlocked = Boolean(status.unlocked);
  } catch {
    vaultConfigured = false;
    vaultUnlocked = false;
  }
}

function showVaultLockScreen(locked) {
  vaultLockScreen.hidden = !locked;
  mediaLibraryContent.hidden = locked;
}

// Bypasses fetchJson deliberately — its 401 handling pops the *main* app
// sign-in dialog (see common.js), which is wrong here: a wrong vault
// password is answered inline (vaultUnlockStatus), the same way the main
// auth dialog's own login form (app.js's showAuthDialog) uses a raw fetch()
// rather than fetchJson for the exact same reason.
async function unlockVault(password) {
  const headers = { 'Content-Type': 'application/json' };
  const token = getStoredToken();
  if (token) headers['X-Indexer-Token'] = token;
  const csrf = getCookieValue('rollcall_csrf');
  if (csrf) headers['X-Rollcall-CSRF'] = csrf;
  const res = await fetch('/api/vault/unlock', {
    method: 'POST',
    headers,
    body: JSON.stringify({ password }),
    credentials: 'same-origin',
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
  return body;
}

function collectionFilters() {
  return {
    search: photoSearchTerm.trim(),
    tag: mediaTagFilter,
    coverage: mediaCoverageFilter,
    vault: mediaVaultFilter,
    type: mediaTypeFilter,
    sort: mediaSort,
    date: mediaDateFilterSelect.value,
  };
}

function renderSavedCollections() {
  const selected = savedCollectionSelect.value;
  savedCollectionSelect.innerHTML = '';
  const placeholder = document.createElement('option');
  placeholder.value = '';
  placeholder.textContent = 'Saved collections';
  savedCollectionSelect.appendChild(placeholder);
  for (const collection of savedCollections) {
    const option = document.createElement('option');
    option.value = collection.id;
    option.textContent = collection.name;
    savedCollectionSelect.appendChild(option);
  }
  savedCollectionSelect.value = savedCollections.some((collection) => collection.id === selected)
    ? selected
    : '';
  deleteCollectionBtn.hidden = !savedCollectionSelect.value;
}

async function loadSavedCollections() {
  try {
    const data = await fetchJson('/api/media/collections');
    savedCollections = data.collections || [];
    renderSavedCollections();
  } catch {
    // Optional for embedded hosts that have not wired persistence yet.
    savedCollections = [];
    renderSavedCollections();
  }
}

async function saveCurrentCollection() {
  const name = window.prompt('Name this collection');
  if (name === null) return;
  try {
    const data = await fetchJson('/api/media/collections', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, filters: collectionFilters() }),
    });
    savedCollections.push(data.collection);
    renderSavedCollections();
    savedCollectionSelect.value = data.collection.id;
    deleteCollectionBtn.hidden = false;
  } catch (err) {
    showToast(`Could not save collection: ${err.message}`, 'error');
  }
}

async function deleteCurrentCollection() {
  const id = savedCollectionSelect.value;
  if (!id || !window.confirm('Delete this saved collection?')) return;
  try {
    await fetchJson(`/api/media/collections/${encodeURIComponent(id)}`, { method: 'DELETE' });
    savedCollections = savedCollections.filter((collection) => collection.id !== id);
    renderSavedCollections();
  } catch (err) {
    showToast(`Could not delete collection: ${err.message}`, 'error');
  }
}

function applySavedCollection() {
  const collection = savedCollections.find((item) => item.id === savedCollectionSelect.value);
  deleteCollectionBtn.hidden = !collection;
  if (!collection) return;
  const filters = collection.filters || {};
  photoSearchTerm = filters.search || '';
  photoSearchInput.value = photoSearchTerm;
  mediaTagFilter = filters.tag || null;
  mediaCoverageFilter = filters.coverage || null;
  mediaVaultFilter = ['vaulted', 'unvaulted'].includes(filters.vault) ? filters.vault : null;
  mediaTypeFilter = ['image', 'video'].includes(filters.type) ? filters.type : null;
  mediaSort = ['date-desc', 'date-asc', 'name'].includes(filters.sort) ? filters.sort : 'date-desc';
  mediaSortSelect.value = mediaSort;
  mediaDateFilterSelect.value = ['today', 'week', 'month', 'older'].includes(filters.date)
    ? filters.date
    : '';
  saveBrowseState();
  refreshMedia(true);
}

async function refreshMedia(reset = true) {
  if (mediaVaultFilter === 'vaulted') {
    await refreshVaultStatus();
    vaultLockBtn.hidden = !(vaultConfigured && vaultUnlocked);
    if (vaultConfigured && !vaultUnlocked) {
      mediaFiles = [];
      mediaOffset = 0;
      mediaTotal = 0;
      renderMediaTypeSummary({});
      mediaLoadMoreBtn.hidden = true;
      showVaultLockScreen(true);
      return;
    }
  } else {
    vaultLockBtn.hidden = true;
  }
  showVaultLockScreen(false);

  const requestId = ++mediaRequestId;
  const offset = reset ? 0 : mediaOffset;
  if (reset && mediaFiles.length === 0) renderGridSkeleton(mediaGrid, 10);
  if (!reset) mediaLoadMoreBtn.disabled = true;
  try {
    const term = encodeURIComponent(photoSearchTerm.trim());
    const tagParam = mediaTagFilter ? `&tag=${encodeURIComponent(mediaTagFilter)}` : '';
    const coverageParam = mediaCoverageFilter
      ? `&coverage=${encodeURIComponent(mediaCoverageFilter)}`
      : '';
    const dateParam = mediaDateFilterSelect.value
      ? `&date=${mediaDateFilterSelect.value}${mediaDateFilterSelect.value === 'today' ? `&dateOffset=${new Date().getTimezoneOffset()}` : ''}`
      : '';
    const vaultParam = mediaVaultFilter ? `&vault=${encodeURIComponent(mediaVaultFilter)}` : '';
    const typeParam = mediaTypeFilter ? `&type=${encodeURIComponent(mediaTypeFilter)}` : '';
    const sortParam = mediaSort === 'date-desc' ? '' : `&sort=${encodeURIComponent(mediaSort)}`;
    const data = await fetchJson(
      `/api/media/media-list?limit=${PAGE_SIZE}&offset=${offset}&search=${term}${tagParam}${coverageParam}${vaultParam}${typeParam}${sortParam}${dateParam}`,
    );
    if (requestId !== mediaRequestId) return;
    mediaFiles = reset ? data.files || [] : mediaFiles.concat(data.files || []);
    mediaOffset = offset + (data.files || []).length;
    mediaTotal = typeof data.total === 'number' ? data.total : mediaFiles.length;
    renderMediaTypeSummary(data.typeCounts);
    if (reset) await refreshMediaTags();
    renderMedia();
  } catch (err) {
    if (requestId !== mediaRequestId) return;
    if (reset) mediaFiles = [];
    mediaGrid.innerHTML = '';
    mediaGrid.setAttribute('aria-busy', 'false');
    mediaEmptyState.hidden = false;
    mediaEmptyState.textContent = `Could not load media: ${err.message}`;
    mediaLoadMoreBtn.hidden = true;
  } finally {
    if (requestId === mediaRequestId) mediaLoadMoreBtn.disabled = false;
  }
}

// Library-wide hashtag list (from every media file's caption, not just
// what's loaded) — lets the tag list/filter reach files outside the
// current page, same reasoning as person.js's per-person tag list.
async function refreshMediaTags() {
  try {
    const data = await fetchJson('/api/media/tags');
    mediaTags = data.tags || [];
  } catch {
    mediaTags = [];
  }
  renderMediaTagListBar();
}

// Filtering by tag runs server-side (see refreshMedia's `tag` param) —
// mirrors why app.js's paginated main grid never got a client-side
// tag-click filter (see the comment on renderMediaCardMeta's onTagClick).
function setTagFilter(tag) {
  mediaTagFilter = mediaTagFilter === tag ? null : tag;
  saveBrowseState();
  refreshMedia(true);
}

// Same as setTagFilter but idempotent — always ends up filtered by `tag`,
// never clears it. setTagFilter's toggle-off-if-already-active behavior is
// right for a tag chip you can click again to clear, but wrong for the
// command palette's "jump to this tag" (see command-palette.js): re-running
// the same palette search while already filtered by that tag would
// otherwise clear the filter instead of leaving it alone.
//
// Also clears any active search term first — same reasoning as
// renderFavMediaCard's tag-chip handler above: a leftover one would
// silently AND with this tag filter and narrow the results in a way
// nothing on screen explains, since the palette's whole point is "show me
// everything with this tag."
function setTagFilterTo(tag) {
  photoSearchTerm = '';
  photoSearchInput.value = '';
  mediaTagFilter = tag;
  saveBrowseState();
  refreshMedia(true);
}

// A busy account's captions can produce hundreds of distinct hashtags
// (mediaTags is already sorted by count desc — see collectTagCounts) —
// rendering every one turns this bar into a wall of one-off tags. Collapse
// past MEDIA_TAG_COLLAPSE_LIMIT behind a toggle instead; the currently
// active filter tag is always kept visible even while collapsed, so
// clearing it via the tag-filter bar's own "Clear" isn't the only way back.
const MEDIA_TAG_COLLAPSE_LIMIT = 10;

function renderMediaTagListBar() {
  mediaTagListEl.innerHTML = '';
  mediaTagListEl.hidden = mediaTags.length === 0;

  const collapsible = !mediaTagsExpanded && mediaTags.length > MEDIA_TAG_COLLAPSE_LIMIT;
  const visible = collapsible
    ? mediaTags
        .slice(0, MEDIA_TAG_COLLAPSE_LIMIT)
        .concat(
          mediaTagFilter &&
            !mediaTags.slice(0, MEDIA_TAG_COLLAPSE_LIMIT).some((t) => t.tag === mediaTagFilter)
            ? mediaTags.filter((t) => t.tag === mediaTagFilter)
            : [],
        )
    : mediaTags;

  for (const { tag, count } of visible) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'tag-chip' + (tag === mediaTagFilter ? ' active' : '');
    chip.textContent = `${tag} (${count})`;
    chip.title = `${tag} (${count})`; // full text on hover — .tag-chip truncates long tags
    chip.onclick = () => setTagFilter(tag);
    mediaTagListEl.appendChild(chip);
  }

  if (mediaTags.length > MEDIA_TAG_COLLAPSE_LIMIT) {
    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'tag-list-toggle';
    toggle.textContent = mediaTagsExpanded
      ? 'Show fewer tags'
      : `Show all ${mediaTags.length} tags`;
    toggle.onclick = () => {
      mediaTagsExpanded = !mediaTagsExpanded;
      renderMediaTagListBar();
    };
    mediaTagListEl.appendChild(toggle);
  }
}

// Replaces the old per-card coverage badge (see renderMediaCard's own
// comment) — "faces"/"no-faces"/"unscanned" chrome sitting on every one of
// hundreds of cards regardless of whether anyone's actually filtering by
// it. No per-chip counts: mediaTotal reflects whatever's currently
// filtered (search/tag/coverage together), so it can't answer "how many
// of the *other* buckets are there" without a separate request — a plain
// toggle is simpler and avoids showing stale/misleading numbers.
const MEDIA_COVERAGE_OPTIONS = [
  { value: null, label: 'All' },
  { value: 'faces', label: 'Has faces' },
  { value: 'no-faces', label: 'No faces' },
  { value: 'unscanned', label: 'Unscanned' },
];

function renderMediaCoverageFilterBar() {
  mediaCoverageFilterEl.innerHTML = '';
  for (const { value, label } of MEDIA_COVERAGE_OPTIONS) {
    const chip = document.createElement('button');
    chip.type = 'button';
    const isActive = value === mediaCoverageFilter;
    chip.className = 'tag-chip' + (isActive ? ' active' : '');
    chip.setAttribute('aria-pressed', String(isActive));
    chip.textContent = label;
    chip.onclick = () => {
      if (mediaCoverageFilter === value) return;
      mediaCoverageFilter = value;
      saveBrowseState();
      renderMediaCoverageFilterBar();
      refreshMedia(true);
    };
    mediaCoverageFilterEl.appendChild(chip);
  }
}

function renderMediaTagFilterBar() {
  mediaTagFilterEl.innerHTML = '';
  mediaTagFilterEl.hidden = !mediaTagFilter;
  if (mediaTagFilterEl.hidden) return;

  const label = document.createElement('span');
  label.textContent = `Filtering by ${mediaTagFilter}`;
  mediaTagFilterEl.appendChild(label);

  const clearBtn = document.createElement('button');
  clearBtn.type = 'button';
  clearBtn.textContent = 'Clear';
  clearBtn.onclick = () => setTagFilter(null);
  mediaTagFilterEl.appendChild(clearBtn);
}

// Grouping key for a day, from file.createdAt (unix seconds) — mediaFiles
// arrives sorted newest-first by createdAt (see mediaScanner.js), so same-
// day files are always contiguous and a header only needs inserting when
// this key changes from the previous file's.
function mediaDayKey(unixSeconds) {
  if (typeof unixSeconds !== 'number' || !Number.isFinite(unixSeconds)) {
    return null;
  }
  const d = new Date(unixSeconds * 1000);
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
}

function formatDayHeader(unixSeconds) {
  try {
    return new Date(unixSeconds * 1000).toLocaleDateString(undefined, {
      weekday: 'long',
      month: 'short',
      day: 'numeric',
      year: 'numeric',
    });
  } catch {
    return null;
  }
}

function formatMonthYear(unixSeconds) {
  try {
    return new Date(unixSeconds * 1000).toLocaleDateString(undefined, {
      month: 'long',
      year: 'numeric',
    });
  } catch {
    return null;
  }
}

// ── Virtualized media grid (Photos/Library tab) ──
// mediaFiles grows into the hundreds/thousands as the library grows —
// mounting every file's card into the DOM at once (the old behavior:
// renderMedia() fully rebuilt the grid from scratch on every "load more",
// keeping every previously-loaded card mounted forever) gets slow and
// memory-heavy well before that, especially with <video> elements in play.
// This windows the DOM instead: mediaFiles + date headers are packed into
// logical "rows" matching how .media-grid's own CSS Grid auto-fill lays
// them out, and only rows within the viewport (+ overscan) are ever
// actually mounted. Two spacer elements, sized from measured row heights,
// stand in for everything else — real DOM node count stays bounded
// regardless of library size, while scrollbar size/position (and the
// load-more sentinel's real position below the grid) stay correct.
function mediaGridMetrics() {
  if (mediaDensity === 'compact') return { minWidth: 150, gap: 10 };
  if (mediaDensity === 'comfortable') return { minWidth: 260, gap: 18 };
  return { minWidth: 200, gap: 14 };
}
const MEDIA_OVERSCAN_ROWS = 4;
const MEDIA_DEFAULT_ROW_HEIGHT = 360; // refined per-row once actually measured

let mediaRows = []; // [{type:'header', label, monthYear} | {type:'cards', files:[...]}]
// Parallel to mediaRows — each entry starts as an estimate and gets
// overwritten with a real measured value the first time that row is
// mounted, so spacer sizing (and therefore scroll math) gets more accurate
// the more of the grid the user has actually scrolled past. Rows vary in
// height (optional caption/tags/stats), so this is an approximation, not
// pixel-perfect — acceptable for a scrollbar/spacer, not for content itself.
let mediaRowHeights = [];
// Parallel to mediaRows/mediaRowHeights — identity of the row a stored
// height was actually measured from. A "load more" append keeps existing
// row boundaries valid (same order, same column count), so index-only
// bookkeeping would be enough for that case alone — but a content reset
// (new search/tag filter/switchTab, all calling refreshMedia(true)) can
// replace mediaFiles wholesale while the column count stays the same, so
// `columnsChanged` alone can't detect it. Without a per-row identity check,
// index i's stale height (e.g. a ~380px card-row height) could silently
// get reused for a completely different row (e.g. a ~60px header row) that
// happens to land at the same index in the new list, desyncing the
// spacers/scrollbar/date-indicator math for every row that hasn't been
// remounted-and-remeasured yet.
let mediaRowKeys = [];
let mediaVisibleStart = 0;
let mediaVisibleEnd = -1; // inclusive; -1 means nothing mounted yet
let mediaSpacerTop = null;
let mediaSpacerBottom = null;
let mediaColumnsPerRowCache = 1;
// rowIndex -> that row's mounted DOM elements, in order. Lets
// renderVisibleMediaRows diff the previous mounted window against the new
// one and touch only the rows that actually entered/left, instead of
// tearing down and rebuilding every mounted row on every scroll tick
// (which would destroy focus on a keyboard-focused thumbnail and restart
// every <img>/<video>'s load mid-scroll — most of the point of windowing
// in the first place).
let mediaRowEls = new Map();
// Kept sorted ascending, mirrors mediaRowEls' keys — used to find the
// correct DOM insertion point for a newly-mounted row without scanning
// mediaGrid's actual children.
let mediaMountedRowIndices = [];

function mediaColumnsPerRow() {
  // Same formula CSS Grid's own `repeat(auto-fill, minmax(W, 1fr))` uses to
  // decide column count from container width — has to match, or rows here
  // won't correspond to the grid's actual visual rows.
  const width = mediaGrid.clientWidth || 0;
  const { minWidth, gap } = mediaGridMetrics();
  const cols = Math.floor((width + gap) / (minWidth + gap));
  return Math.max(1, cols);
}

function estimateMediaRowHeight(row) {
  return row.type === 'header' ? MEDIA_DEFAULT_ROW_HEIGHT / 6 : MEDIA_DEFAULT_ROW_HEIGHT;
}

// Identifies a row's actual content, not just its position — a header row
// by its label (unique per day), a cards row by its first file's url
// (unique per file, and a row's file composition never changes once built
// except by appending past its end, which doesn't affect earlier rows).
// See mediaRowKeys above for why this matters.
function mediaRowKey(row) {
  return row.type === 'header' ? `h:${row.label}` : `c:${row.files[0].url}`;
}

// Rebuilds mediaRows from mediaFiles (+ date headers, same placement rule
// as before: a header before the first file of a new day) chunked into
// rows of mediaColumnsPerRow() cards apiece. A "load more" append keeps
// existing row boundaries valid (same order, same column count) so their
// measured heights carry over; a column-count change (resize) invalidates
// every row boundary, so heights reset to the estimate; a content reset
// (same column count, different mediaFiles) is caught per-row via
// mediaRowKey instead.
function buildMediaRows() {
  const columns = mediaColumnsPerRow();
  const columnsChanged = columns !== mediaColumnsPerRowCache;
  mediaColumnsPerRowCache = columns;

  const rows = [];
  let currentRowFiles = [];
  let lastDayKey = null;
  const flush = () => {
    if (currentRowFiles.length) {
      rows.push({ type: 'cards', files: currentRowFiles });
      currentRowFiles = [];
    }
  };
  for (const file of mediaFiles) {
    if (mediaView !== 'grid' && mediaSort !== 'name') {
      const dayKey = mediaDayKey(file.createdAt);
      if (dayKey !== null && dayKey !== lastDayKey) {
        flush();
        rows.push({
          type: 'header',
          label: formatDayHeader(file.createdAt) || '',
          monthYear: formatMonthYear(file.createdAt) || '',
        });
        lastDayKey = dayKey;
      }
    }
    currentRowFiles.push(file);
    if (currentRowFiles.length === columns) flush();
  }
  flush();
  mediaRows = rows;

  if (columnsChanged) {
    mediaRowHeights = mediaRows.map(estimateMediaRowHeight);
    mediaRowKeys = mediaRows.map(mediaRowKey);
    return;
  }
  mediaRowHeights.length = mediaRows.length;
  mediaRowKeys.length = mediaRows.length;
  for (let i = 0; i < mediaRows.length; i++) {
    const row = mediaRows[i];
    const key = mediaRowKey(row);
    if (mediaRowKeys[i] !== key) {
      mediaRowHeights[i] = estimateMediaRowHeight(row);
      mediaRowKeys[i] = key;
    }
  }
}

function mediaRowTop(index) {
  let top = 0;
  for (let i = 0; i < index; i++) top += mediaRowHeights[i];
  return top;
}

function mediaTotalHeight() {
  return mediaRowHeights.reduce((sum, h) => sum + h, 0);
}

function ensureMediaSpacers() {
  if (!mediaSpacerTop) {
    mediaSpacerTop = document.createElement('div');
    mediaSpacerTop.className = 'media-grid-spacer';
  }
  if (!mediaSpacerBottom) {
    mediaSpacerBottom = document.createElement('div');
    mediaSpacerBottom.className = 'media-grid-spacer';
  }
  // Re-attach if something cleared mediaGrid out from under us (the empty-
  // rows branch below does this, and so does refreshMedia()'s error path) —
  // covers both "never attached yet" and "was attached, got wiped".
  if (!mediaGrid.contains(mediaSpacerTop)) {
    mediaGrid.appendChild(mediaSpacerTop);
    mediaGrid.appendChild(mediaSpacerBottom);
  }
}

// Builds row `index`'s DOM (a header div, or one card per file) and inserts
// it at the correct position — right before the first element of the
// nearest already-mounted row with a higher index, or the bottom spacer if
// this is now the highest-index mounted row. Keeps mediaGrid's actual
// child order matching mediaRows' order without needing to touch any
// other already-mounted row.
function mountMediaRow(index) {
  const row = mediaRows[index];
  const els = [];
  if (row.type === 'header') {
    const header = document.createElement('div');
    header.className = 'media-date-header';
    header.textContent = row.label;
    els.push(header);
  } else {
    for (const file of row.files) els.push(renderMediaCard(file));
  }

  let insertBefore = mediaSpacerBottom;
  for (const otherIndex of mediaMountedRowIndices) {
    if (otherIndex > index) {
      insertBefore = mediaRowEls.get(otherIndex)[0];
      break;
    }
  }
  for (const el of els) mediaGrid.insertBefore(el, insertBefore);

  mediaRowEls.set(index, els);
  const pos = mediaMountedRowIndices.findIndex((x) => x > index);
  if (pos === -1) mediaMountedRowIndices.push(index);
  else mediaMountedRowIndices.splice(pos, 0, index);
  return els;
}

function unmountMediaRow(index) {
  const els = mediaRowEls.get(index);
  if (els) for (const el of els) el.remove();
  mediaRowEls.delete(index);
  const pos = mediaMountedRowIndices.indexOf(index);
  if (pos !== -1) mediaMountedRowIndices.splice(pos, 1);
}

function unmountAllMediaRows() {
  for (const els of mediaRowEls.values()) for (const el of els) el.remove();
  mediaRowEls.clear();
  mediaMountedRowIndices = [];
}

// .media-date-header has a margin-top on every entry but the very first
// row of the whole grid (see app.css) — keyed off the row's own index,
// not "first mounted", since the first mounted row isn't necessarily row 0
// once windowed. All cards in a row stretch to the same grid-row height
// (CSS Grid's default align-items: stretch), so sampling the first is enough.
function measureMediaRow(index) {
  const els = mediaRowEls.get(index);
  if (!els || !els.length) return;
  const row = mediaRows[index];
  mediaRowHeights[index] =
    row.type === 'header'
      ? els[0].offsetHeight + (index > 0 ? 6 : 0)
      : els[0].offsetHeight + mediaGridMetrics().gap;
}

// Mounts real DOM for whichever rows now fall within the viewport (+
// overscan) and resizes the two spacers so total scroll height stays
// correct for rows that aren't mounted. Diffs the previous mounted window
// against the new one and only touches rows that actually entered or left
// — rebuilding every mounted row on every scroll tick would tear down a
// keyboard-focused thumbnail (focus falls back to <body>, tab order
// restarts) and restart every <img>/<video>'s load mid-scroll, undoing
// most of the point of windowing. `force` skips that diff and remounts
// everything unconditionally — needed whenever mediaRows' actual content
// changed (a fresh search/tag filter can reuse the same start/end indices
// for entirely different files, where reusing old DOM would be wrong, not
// an optimization).
function renderVisibleMediaRows(force) {
  ensureMediaSpacers();
  if (!mediaRows.length) {
    unmountAllMediaRows();
    mediaVisibleStart = 0;
    mediaVisibleEnd = -1;
    return;
  }

  const gridTop = mediaGrid.getBoundingClientRect().top + window.scrollY;
  const viewTop = window.scrollY - gridTop;
  const viewBottom = viewTop + window.innerHeight;

  let start = 0;
  let acc = 0;
  while (start < mediaRows.length && acc + mediaRowHeights[start] < viewTop) {
    acc += mediaRowHeights[start];
    start++;
  }
  start = Math.max(0, start - MEDIA_OVERSCAN_ROWS);

  let end = start;
  acc = mediaRowTop(start);
  while (end < mediaRows.length && acc < viewBottom) {
    acc += mediaRowHeights[end];
    end++;
  }
  end = Math.min(mediaRows.length - 1, end - 1 + MEDIA_OVERSCAN_ROWS);

  if (!force && start === mediaVisibleStart && end === mediaVisibleEnd) {
    mediaSpacerTop.style.height = `${mediaRowTop(mediaVisibleStart)}px`;
    mediaSpacerBottom.style.height = `${mediaTotalHeight() - mediaRowTop(mediaVisibleEnd + 1)}px`;
    return;
  }

  if (force) {
    unmountAllMediaRows();
  } else {
    for (const index of [...mediaMountedRowIndices]) {
      if (index < start || index > end) unmountMediaRow(index);
    }
  }

  const newlyMounted = [];
  for (let i = start; i <= end; i++) {
    if (!mediaRowEls.has(i)) {
      mountMediaRow(i);
      newlyMounted.push(i);
    }
  }
  for (const i of newlyMounted) measureMediaRow(i);

  mediaSpacerTop.style.height = `${mediaRowTop(start)}px`;
  mediaSpacerBottom.style.height = `${mediaTotalHeight() - mediaRowTop(end + 1)}px`;
  mediaVisibleStart = start;
  mediaVisibleEnd = end;
}

let mediaResizeRaf = null;
function handleMediaResize() {
  if (activeTab !== 'photos') return;
  if (mediaResizeRaf) return;
  mediaResizeRaf = requestAnimationFrame(() => {
    mediaResizeRaf = null;
    const columnsBefore = mediaColumnsPerRowCache;
    buildMediaRows();
    renderVisibleMediaRows(mediaColumnsPerRowCache !== columnsBefore);
    updateMediaDateIndicator();
  });
}
window.addEventListener('resize', handleMediaResize, { passive: true });

function renderMedia() {
  clearGridSkeleton(mediaGrid);
  mediaGrid.setAttribute('aria-busy', 'false');
  mediaEmptyState.hidden = mediaFiles.length > 0;
  const filters = [
    photoSearchTerm.trim() ? `Search: ${photoSearchTerm.trim()}` : null,
    mediaDateFilterSelect.value
      ? `Date: ${mediaDateFilterSelect.selectedOptions?.[0]?.textContent || mediaDateFilterSelect.value}`
      : null,
    mediaTagFilter ? `Tag: ${mediaTagFilter}` : null,
    mediaTypeFilter ? (mediaTypeFilter === 'image' ? 'Photos' : 'Videos') : null,
    mediaCoverageFilter ? `Face status: ${mediaCoverageFilter}` : null,
  ].filter(Boolean);
  mediaEmptyState.textContent = filters.length
    ? 'No matching media. Clear filters or try another search.'
    : activeTab === 'vault'
      ? 'Your vault is empty. Select media in Library and choose Add to vault.'
      : 'Your library is empty. Use Add media to upload photos or videos.';
  const summary = document.getElementById('library-active-filters');
  if (summary) summary.textContent = filters.length ? filters.join(' · ') : '';
  const count = document.getElementById('library-filter-count');
  if (count) count.textContent = filters.length ? `(${filters.length})` : '';
  const clear = document.getElementById('library-clear-filters');
  if (clear) clear.hidden = filters.length === 0;

  buildMediaRows();
  renderVisibleMediaRows(true);
  updateMediaDateIndicator();

  mediaLoadMoreBtn.hidden = mediaOffset >= mediaTotal;
  renderMediaTagListBar();
  renderMediaTagFilterBar();
  renderMediaCoverageFilterBar();
  renderMediaTypeFilterBar();
  updateMediaBulkBar();
}

const MEDIA_TYPE_OPTIONS = [
  { value: null, label: 'All types' },
  { value: 'image', label: 'Photos' },
  { value: 'video', label: 'Videos' },
];

function renderMediaTypeSummary(counts = {}) {
  const image = Number.isFinite(counts.image) ? counts.image : 0;
  const video = Number.isFinite(counts.video) ? counts.video : 0;
  mediaTypeSummaryEl.textContent = `This view: ${image} ${image === 1 ? 'photo' : 'photos'} · ${video} ${video === 1 ? 'video' : 'videos'}`;
}

function renderMediaTypeFilterBar() {
  mediaTypeFilterEl.innerHTML = '';
  for (const { value, label } of MEDIA_TYPE_OPTIONS) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'tag-chip' + (value === mediaTypeFilter ? ' active' : '');
    chip.setAttribute('aria-pressed', String(value === mediaTypeFilter));
    chip.textContent = label;
    chip.onclick = () => {
      if (mediaTypeFilter === value) return;
      mediaTypeFilter = value;
      saveBrowseState();
      renderMediaTypeFilterBar();
      refreshMedia(true);
    };
    mediaTypeFilterEl.appendChild(chip);
  }
}

// Bulk select (Photos tab only — see the "Select" toggle in its toolbar).
// Backed by the batch-delete endpoint that already existed server-side
// (DELETE /api/media/batch, lib/faceRoutes.js) with no client ever calling
// it; bulk favorite has no batch endpoint, so it just fires the existing
// single-file toggle per selected file that isn't already favorited.
function setMediaSelectMode(on) {
  mediaSelectMode = on;
  if (!on) mediaSelectedUrls.clear();
  mediaSelectToggle.textContent = on ? 'Cancel' : 'Select';
  mediaSelectToggle.classList.toggle('active', on);
  mediaSelectToggle.setAttribute('aria-pressed', String(on));
  renderMedia();
}

function updateMediaBulkBar() {
  // Drop selections for files no longer in mediaFiles — a reset (new
  // search/tag filter) replaces mediaFiles outright, so a stale selection
  // from before would otherwise keep counting/deleting files that aren't
  // even visible anymore. A "load more" append only adds to mediaFiles, so
  // this never drops a selection still on screen.
  const currentUrls = new Set(mediaFiles.map((file) => file.url));
  for (const url of mediaSelectedUrls) {
    if (!currentUrls.has(url)) mediaSelectedUrls.delete(url);
  }

  const n = mediaSelectedUrls.size;
  mediaBulkBarEl.hidden = !mediaSelectMode || n === 0;
  mediaBulkCountEl.textContent = `${n} selected`;
  const selectedFiles = mediaFiles.filter((file) => mediaSelectedUrls.has(file.url));
  mediaBulkVaultBtn.hidden =
    !mediaSelectMode || n === 0 || !selectedFiles.some((file) => !file.vaultId);
}

async function bulkAdoptSelectedMedia() {
  const urls = Array.from(mediaSelectedUrls).filter((url) => {
    const file = mediaFiles.find((candidate) => candidate.url === url);
    return file && !file.vaultId;
  });
  if (!urls.length) return;
  try {
    const result = await fetchJson('/api/media/vault/adopt', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ urls }),
    });
    setMediaSelectMode(false);
    await refreshMedia();
    const adopted = result.adopted?.length || 0;
    const duplicates = result.duplicates?.length || 0;
    showToast(
      `Added ${adopted} file${adopted === 1 ? '' : 's'} to the vault${duplicates ? `; skipped ${duplicates} duplicate${duplicates === 1 ? '' : 's'}` : ''}.`,
    );
  } catch (err) {
    showToast(`Could not add media to the vault: ${err.message}`, 'error');
  }
}

async function bulkDeleteSelectedMedia() {
  const urls = Array.from(mediaSelectedUrls);
  if (!urls.length) return;
  if (
    !window.confirm(
      `Delete ${urls.length} file${urls.length === 1 ? '' : 's'}? This removes them from disk and cannot be undone.`,
    )
  )
    return;
  try {
    const result = await fetchJson('/api/media/batch', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ urls }),
    });
    const { failedUrls } = partitionBatchDeleteResult(result, urls);
    mediaSelectedUrls = new Set(failedUrls);
    setMediaSelectMode(failedUrls.length > 0);
    await refreshCoverage();
    await refreshMedia();
    if (activeTab === 'favorites') await refreshFavMedia(true);
    await refreshPersons();
    await refreshUnknownPersons();
    if (failedUrls.length) {
      showToast(
        `${failedUrls.length} file${failedUrls.length === 1 ? '' : 's'} could not be deleted and remain selected.`,
        'error',
      );
    }
  } catch (err) {
    showToast(`Bulk delete failed: ${err.message}`, 'error');
  }
}

async function bulkFavoriteSelectedMedia() {
  // Already-favorited selections are skipped rather than toggled off —
  // this button only ever means "favorite these", never "unfavorite".
  const toFavorite = Array.from(mediaSelectedUrls).filter((url) => !favoriteUrls.has(url));
  if (!toFavorite.length) return;
  const results = await Promise.allSettled(
    toFavorite.map((url) =>
      fetchJson('/api/media/favorites', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url }),
      }).then(() => url),
    ),
  );
  let failed = 0;
  for (const result of results) {
    if (result.status === 'fulfilled') favoriteUrls.add(result.value);
    else failed++;
  }
  setMediaSelectMode(false);
  if (failed) showToast(`${failed} file(s) could not be favorited.`, 'error');
}

// Sticky "Month Year" indicator, updated from scroll position — shows
// the month/year of the last date header scrolled past the page header,
// like Photos apps' sticky section labels. Computed from mediaRows/
// mediaRowHeights (logical data), not from mounted DOM headers — the
// windowed grid can easily have already unmounted the actual header this
// needs (it's the one at/above the viewport's top edge, exactly the
// region overscan drops first as the user scrolls further into a day's
// section), so scanning real elements the way this used to would go
// stale mid-scroll.
function updateMediaDateIndicator() {
  if (activeTab !== 'photos' || mediaView === 'grid' || mediaSort === 'name' || !mediaRows.length) {
    mediaDateIndicatorEl.hidden = true;
    return;
  }
  const gridTop = mediaGrid.getBoundingClientRect().top + window.scrollY;
  const threshold = window.scrollY - gridTop + 80; // roughly the fixed page header's height
  let current = null;
  let acc = 0;
  for (let i = 0; i < mediaRows.length && acc <= threshold; i++) {
    if (mediaRows[i].type === 'header') current = mediaRows[i];
    acc += mediaRowHeights[i];
  }
  if (!current) {
    mediaDateIndicatorEl.hidden = true;
    return;
  }
  mediaDateIndicatorEl.textContent = current.monthYear;
  mediaDateIndicatorEl.hidden = false;
}

// Coalesced the same way handleMediaResize is — a browser can dispatch
// several scroll events per frame, and without the pending-frame guard
// each one would queue its own rAF callback, running the (not free —
// mounts/unmounts rows) work multiple times in a single frame.
let mediaScrollRaf = null;
window.addEventListener(
  'scroll',
  () => {
    if (mediaScrollRaf) return;
    mediaScrollRaf = requestAnimationFrame(() => {
      mediaScrollRaf = null;
      updateMediaDateIndicator();
      if (activeTab === 'photos') renderVisibleMediaRows(false);
    });
  },
  { passive: true },
);

function renderMediaCard(file) {
  const openThisFile = () => {
    const clickedIndex = mediaFiles.indexOf(file);
    openLightbox(mediaFiles, clickedIndex >= 0 ? clickedIndex : 0, {
      favorite: lightboxFavoriteOptions,
      delete: { onDelete: deleteMediaFile },
      onReverseSearch: (item) => window.searchLibraryImage(item),
    });
  };

  // Select mode swaps the thumbnail's click behavior from "open lightbox"
  // to "toggle selection" — the checkbox itself is just a visible affordance
  // for the same action, not a separate control (clicking the checkbox
  // still stops the click reaching thumb's own listener, since a native
  // checkbox click would otherwise fire twice: once on the input, once
  // bubbling to thumb).
  const toggleSelected = () => {
    if (mediaSelectedUrls.has(file.url)) mediaSelectedUrls.delete(file.url);
    else mediaSelectedUrls.add(file.url);
    updateMediaBulkBar();
    return mediaSelectedUrls.has(file.url);
  };
  return buildMediaCard(file, {
    onOpen: openThisFile,
    onTagClick: setTagFilter,
    selection: {
      enabled: mediaSelectMode,
      isSelected: () => mediaSelectedUrls.has(file.url),
      onToggle: toggleSelected,
    },
    favorite: {
      isFavorite: () => favoriteUrls.has(file.url),
      onToggle: () => toggleFav(file.url),
    },
  });
}

// ── Wiring ──

mediaLoadMoreBtn.addEventListener('click', () => refreshMedia(false));

// The Load more button doubles as the infinite-scroll sentinel. It remains
// mounted while rendering changes only its hidden/disabled state.
const mediaLoadMoreObserver = new IntersectionObserver(
  (entries) => {
    if (entries[0].isIntersecting && !mediaLoadMoreBtn.hidden && !mediaLoadMoreBtn.disabled) {
      refreshMedia(false);
    }
  },
  { rootMargin: '400px' },
);
mediaLoadMoreObserver.observe(mediaLoadMoreBtn);

photoSearchInput.addEventListener('input', (e) => {
  photoSearchTerm = e.target.value;
  saveBrowseState();
  clearTimeout(photoSearchDebounce);
  photoSearchDebounce = setTimeout(() => refreshMedia(true), 300);
});
mediaViewSelect.addEventListener('change', () => {
  mediaView = mediaViewSelect.value;
  mediaRowHeights = [];
  mediaRowKeys = [];
  saveBrowseState();
  renderMedia();
});
mediaSortSelect.addEventListener('change', () => {
  mediaSort = mediaSortSelect.value;
  saveBrowseState();
  refreshMedia(true);
});
mediaDensitySelect.addEventListener('change', () => {
  mediaDensity = mediaDensitySelect.value;
  mediaGrid.dataset.density = mediaDensity;
  mediaRowHeights = [];
  mediaRowKeys = [];
  saveBrowseState();
  renderMedia();
});
savedCollectionSelect.addEventListener('change', applySavedCollection);
saveCollectionBtn.addEventListener('click', saveCurrentCollection);
deleteCollectionBtn.addEventListener('click', deleteCurrentCollection);
mediaSelectToggle.addEventListener('click', () => setMediaSelectMode(!mediaSelectMode));
mediaBulkFavoriteBtn.addEventListener('click', bulkFavoriteSelectedMedia);
mediaBulkVaultBtn.addEventListener('click', bulkAdoptSelectedMedia);
mediaBulkDeleteBtn.addEventListener('click', bulkDeleteSelectedMedia);

vaultUnlockForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  vaultUnlockStatus.textContent = 'Unlocking…';
  try {
    await unlockVault(vaultUnlockPassword.value);
    vaultUnlockPassword.value = '';
    vaultUnlockStatus.textContent = '';
    await refreshMedia(true);
  } catch (err) {
    vaultUnlockStatus.textContent = err.message || 'Unlock failed';
  }
});

vaultLockBtn.addEventListener('click', async () => {
  try {
    await fetchJson('/api/vault/lock', { method: 'POST' });
    window.dispatchEvent(new Event('rollcall-vault-locked'));
  } catch (err) {
    showToast(`Could not lock the vault: ${err.message}`, 'error');
  }
  await refreshMedia(true);
});

window.__rollcallSavedCollectionsReady = loadSavedCollections();

mediaDateFilterSelect.addEventListener('change', () => {
  saveBrowseState();
  refreshMedia(true);
});

const libraryClearFilters = document.getElementById('library-clear-filters');
libraryClearFilters?.addEventListener('click', () => {
  clearTimeout(photoSearchDebounce);
  photoSearchTerm = '';
  photoSearchInput.value = '';
  mediaDateFilterSelect.value = '';
  mediaTagFilter = null;
  mediaTypeFilter = null;
  mediaCoverageFilter = null;
  savedCollectionSelect.value = '';
  deleteCollectionBtn.hidden = true;
  saveBrowseState();
  refreshMedia(true);
  photoSearchInput.focus();
});
