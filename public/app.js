"use strict";
/* global readBrowseContext, writeBrowseContext, renderGridSkeleton, clearGridSkeleton */
/* exported setTagFilterTo */
// setTagFilterTo has no caller inside this file — it exists only for
// command-palette.js's window.setTagFilterTo(), unlike switchTab/
// setTagFilter above it (also consumed externally, but not exclusively —
// this comment keeps eslint's no-unused-vars from flagging it).

const statusBar = document.getElementById("status-bar");
const systemStatusDetails = document.getElementById("system-status-details");
const systemStatusText = document.getElementById("system-status-text");
const coverageEl = document.getElementById("coverage");
const grid = document.getElementById("persons-grid");
const emptyState = document.getElementById("empty-state");
const searchInput = document.getElementById("search");
const hideSinglesCheckbox = document.getElementById("hide-singles");
const favoritesOnlyCheckbox = document.getElementById("favorites-only");
const personsSortSelect = document.getElementById("persons-sort");
const addMediaBtn = document.getElementById("add-media-btn");
const addMediaDialog = document.getElementById("add-media-dialog");
const addMediaCloseBtn = document.getElementById("add-media-close-btn");
const scanBtn = document.getElementById("scan-btn");
const downloadUrlInput = document.getElementById("download-url");
const downloadQualitySelect = document.getElementById("download-quality");
const downloadBtn = document.getElementById("download-btn");
const downloadStatus = document.getElementById("download-status");
const downloadProfileUsernameInput = document.getElementById(
  "download-profile-username",
);
const downloadProfileBtn = document.getElementById("download-profile-btn");
const downloadProfileStatus = document.getElementById(
  "download-profile-status",
);
const downloadProfileProgress = document.getElementById(
  "download-profile-progress",
);
const downloadHistoryToggle = document.getElementById(
  "download-history-toggle",
);
const downloadHistoryList = document.getElementById("download-history-list");
const duplicateSuggestionsSection = document.getElementById(
  "duplicate-suggestions",
);
const duplicateSuggestionsList = document.getElementById(
  "duplicate-suggestions-list",
);
const reviewEmptyState = document.getElementById("review-empty-state");
const reviewRefreshBtn = document.getElementById("review-refresh-btn");
const reviewCount = document.getElementById("review-count");
const mediaGrid = document.getElementById("media-grid");
const mediaEmptyState = document.getElementById("media-empty-state");
const mediaTagListEl = document.getElementById("media-tag-list");
const mediaTagFilterEl = document.getElementById("media-tag-filter");
const mediaCoverageFilterEl = document.getElementById("media-coverage-filter");
const mediaDateIndicatorEl = document.getElementById("media-date-indicator");
const personsLoadMoreBtn = document.getElementById("persons-load-more");
const mediaLoadMoreBtn = document.getElementById("media-load-more");
const photoSearchInput = document.getElementById("photo-search");
const mediaSortSelect = document.getElementById("media-sort");
const mediaDensitySelect = document.getElementById("media-density");
const favPill = document.getElementById("fav-pill");
const favMediaGrid = document.getElementById("fav-media-grid");
const favEmptyState = document.getElementById("fav-empty-state");
const favSortSelect = document.getElementById("fav-sort");
const favPersonFilterSelect = document.getElementById("fav-person-filter");
const favSourceFilterSelect = document.getElementById("fav-source-filter");
const favDateFilterSelect = document.getElementById("fav-date-filter");
const favTypeFilterEl = document.getElementById("fav-type-filter");
const albumsGrid = document.getElementById("albums-grid");
const albumsEmptyState = document.getElementById("albums-empty-state");
const albumSearchInput = document.getElementById("album-search");
const mediaSelectToggle = document.getElementById("media-select-toggle");
const mediaBulkBarEl = document.getElementById("media-bulk-bar");
const mediaBulkCountEl = document.getElementById("media-bulk-count");
const mediaBulkFavoriteBtn = document.getElementById("media-bulk-favorite");
const mediaBulkDeleteBtn = document.getElementById("media-bulk-delete");
const dupScanBtn = document.getElementById("dup-scan-btn");
const dupScanStatusEl = document.getElementById("dup-scan-status");
const dupGroupsEl = document.getElementById("dup-groups");
const dupEmptyState = document.getElementById("dup-empty-state");
const dupBulkBarEl = document.getElementById("dup-bulk-bar");
const dupBulkCountEl = document.getElementById("dup-bulk-count");
const dupBulkDeleteBtn = document.getElementById("dup-bulk-delete");
const followingUsernameInput = document.getElementById("following-username");
const followingLoadBtn = document.getElementById("following-load-btn");
const followingStatusEl = document.getElementById("following-status");
const followingListEl = document.getElementById("following-list");
const followingMoreBtn = document.getElementById("following-more-btn");
const followingEmptyState = document.getElementById("following-empty-state");
const overviewVideo = document.getElementById("overview-video");
const overviewImage = document.getElementById("overview-image");
const overviewCaption = document.getElementById("overview-caption");
const overviewMuteBtn = document.getElementById("overview-mute-btn");
const overviewShuffleBtn = document.getElementById("overview-shuffle-btn");
const overviewPlayBtn = document.getElementById("overview-play-btn");
const overviewFullscreenBtn = document.getElementById("overview-fullscreen-btn");
const overviewIntervalSelect = document.getElementById("overview-interval");
const overviewPlayerEl = document.getElementById("overview-player");
const overviewCounter = document.getElementById("overview-counter");
const overviewPrevBtn = document.getElementById("overview-prev");
const overviewNextBtn = document.getElementById("overview-next");
const overviewEmptyState = document.getElementById("overview-empty-state");
const overviewPersonFilterSelect = document.getElementById("overview-person-filter");
const overviewTypeFilterSelect = document.getElementById("overview-type-filter");
const overviewFavoritesFilterCheckbox = document.getElementById("overview-favorites-filter");

const PAGE_SIZE = 60;
const OVERVIEW_DEFAULT_IMAGE_DURATION = 5000; // ms — flat per-image display time, see plans/overview-media-player.md §3.2
const OVERVIEW_MAX_VIDEO_DURATION = 15000; // ms — cap so a long video doesn't stall the roll
const OVERVIEW_STORAGE_KEY = "overview-muted";
const OVERVIEW_SHUFFLE_STORAGE_KEY = "overview-shuffled";
const OVERVIEW_INTERVAL_STORAGE_KEY = "overview-interval-ms";
const OVERVIEW_INTERVAL_OPTIONS_MS = [3000, 5000, 8000, 12000]; // must match #overview-interval's <option> values
const OVERVIEW_MEDIA_PAGE_SIZE = 200; // server clamps to MAX_PAGE_SIZE regardless (faceRoutes.js)
const FOLLOWING_HANDLE_STORAGE_KEY = "following-last-handle";

let persons = [];
let personsOffset = 0;
let personsTotal = 0;
let allPersonNames = [];
let searchTerm = "";
let searchDebounce = null;
let mediaFiles = [];
let mediaOffset = 0;
let mediaTotal = 0;
let favoriteUrls = new Set();
let favoriteMediaFiles = [];
let favSort = "date-desc"; // "date-desc" | "date-asc" | "person"
let favTypeFilter = null; // null | "image" | "video"
let favPersonFilter = null; // null | the exact label renderFavPersonLabel() produced
let favSourceFilter = null;
let favDateFilter = null;
let favVisibleFiles = []; // favoriteMediaFiles after favSort/favTypeFilter/favPersonFilter — what's actually on screen, so the lightbox opened from a card navigates the same set it was clicked from
let photoSearchTerm = "";
let mediaSort = "date-desc";
let mediaDensity = "standard";
let photoSearchDebounce = null;
let mediaTags = [];
let mediaTagFilter = null;
let mediaCoverageFilter = null; // null | "faces" | "no-faces" | "unscanned" — see renderMediaCoverageFilterBar
let mediaTagsExpanded = false; // collapsed to MEDIA_TAG_COLLAPSE_LIMIT until toggled
let activeTab = "people";
let mediaSelectMode = false;
let mediaSelectedUrls = new Set();
let dupGroups = [];
let dupScanning = false;
let dupHasScanned = false;
let dupLoadedScanAt = null;
let dupStatusRequestId = 0;
let dupPollTimer = null;
// Global across every group, not per-group — one "Delete selected" click is
// meant to clear out everything picked across the whole scan in one go, not
// just whichever group happens to be on screen.
let dupSelectedUrls = new Set();
let followingUsers = [];
let followingUsername = "";
let followingCount = 30; // grows by FOLLOWING_PAGE_SIZE per "Load more" — see loadFollowing()
let followingHasMore = false;
let followingLoading = false;
let followingLoaded = false; // distinguishes "never loaded" from "loaded, zero results" for the empty state
// overviewMediaList is the list actually being played — sequential (server
// order) normally, or a shuffled permutation of overviewBaseList when
// overviewIsShuffled is on. Keeping a separate overviewBaseList lets
// toggling shuffle off restore true chronological order rather than
// whatever order the last shuffle left things in.
let overviewBaseList = [];
let overviewAllMedia = [];
let overviewMediaList = [];
let overviewCurrentIndex = 0;
let overviewIsPlaying = false;
let overviewIsPaused = false; // distinct from stopped — visibilitychange pause keeps position/timing
let overviewIsMuted = true; // starts muted, see loadOverviewMutePreference()
let overviewIsShuffled = false; // see loadOverviewShufflePreference()
let overviewImageDuration = OVERVIEW_DEFAULT_IMAGE_DURATION; // ms — user-adjustable via #overview-interval, see loadOverviewIntervalPreference()
let overviewDisplayTimer = null; // setTimeout for the current item's display duration
let overviewPersonFilter = null;
let overviewTypeFilter = null;
let overviewFavoritesOnly = false;

let personsRequestId = 0;
let mediaRequestId = 0;
let favMediaRequestId = 0;
let mediaCoverage = { indexed: [], detected: [] };

function saveBrowseState() {
  writeBrowseContext({
    activeTab,
    searchTerm,
    hideSingles: hideSinglesCheckbox.checked,
    favoritesOnly: favoritesOnlyCheckbox.checked,
    personsSort: personsSortSelect.value,
    photoSearchTerm,
    mediaTagFilter,
    mediaCoverageFilter,
    mediaSort,
    mediaDensity,
    favSort,
    favTypeFilter,
    favPersonFilter,
    favSourceFilter,
    favDateFilter,
    overviewPersonFilter,
    overviewTypeFilter,
    overviewFavoritesOnly,
    scrollY: window.scrollY || 0,
    personOrder: persons.map((person) => person.id),
  });
}

function restoreBrowseState() {
  const state = readBrowseContext();
  searchTerm = typeof state.searchTerm === "string" ? state.searchTerm : "";
  searchInput.value = searchTerm;
  if (typeof state.hideSingles === "boolean") hideSinglesCheckbox.checked = state.hideSingles;
  if (typeof state.favoritesOnly === "boolean") favoritesOnlyCheckbox.checked = state.favoritesOnly;
  if (["", "count"].includes(state.personsSort)) personsSortSelect.value = state.personsSort;
  photoSearchTerm = typeof state.photoSearchTerm === "string" ? state.photoSearchTerm : "";
  photoSearchInput.value = photoSearchTerm;
  mediaTagFilter = typeof state.mediaTagFilter === "string" ? state.mediaTagFilter : null;
  mediaCoverageFilter = ["faces", "no-faces", "unscanned"].includes(state.mediaCoverageFilter)
    ? state.mediaCoverageFilter
    : null;
  mediaSort = ["date-desc", "date-asc", "name"].includes(state.mediaSort) ? state.mediaSort : "date-desc";
  mediaSortSelect.value = mediaSort;
  mediaDensity = ["compact", "standard", "comfortable"].includes(state.mediaDensity)
    ? state.mediaDensity
    : "standard";
  mediaDensitySelect.value = mediaDensity;
  mediaGrid.dataset.density = mediaDensity;
  favSort = ["date-desc", "date-asc", "person"].includes(state.favSort) ? state.favSort : "date-desc";
  favSortSelect.value = favSort;
  favTypeFilter = ["image", "video"].includes(state.favTypeFilter) ? state.favTypeFilter : null;
  favPersonFilter = typeof state.favPersonFilter === "string" ? state.favPersonFilter : null;
  favSourceFilter = typeof state.favSourceFilter === "string" ? state.favSourceFilter : null;
  favDateFilter = ["today", "week", "month", "older"].includes(state.favDateFilter) ? state.favDateFilter : null;
  favDateFilterSelect.value = favDateFilter || "";
  overviewPersonFilter = typeof state.overviewPersonFilter === "string" ? state.overviewPersonFilter : null;
  overviewTypeFilter = ["image", "video"].includes(state.overviewTypeFilter) ? state.overviewTypeFilter : null;
  overviewFavoritesOnly = Boolean(state.overviewFavoritesOnly);
  overviewTypeFilterSelect.value = overviewTypeFilter || "";
  overviewFavoritesFilterCheckbox.checked = overviewFavoritesOnly;
  return state;
}

async function refreshStatus() {
  try {
    const status = await fetchJson("/api/media/index-status");
    statusBar.classList.remove("error");
    const state = status.error ? "warning" : "healthy";
    systemStatusDetails.dataset.state = state;
    systemStatusText.textContent = state;
    const parts = [`sidecar: ${status.sidecar}`, `model: ${status.model}`];
    if (status.running) {
      parts.push(`indexing: ${status.done}/${status.total} (${status.phase})`);
    } else {
      parts.push("idle");
    }
    if (status.error) parts.push(`last error: ${status.error}`);
    statusBar.textContent = parts.join(" · ");
    updateSidebarJobsIndicator(status);
    return status;
  } catch (err) {
    statusBar.classList.add("error");
    statusBar.textContent = `Status unavailable: ${err.message}`;
    systemStatusDetails.dataset.state = "error";
    systemStatusText.textContent = "error";
    updateSidebarJobsIndicator(null);
    return null;
  }
}

// Idle background catch-all so the sidebar indicator (and this page's own
// header status bar) still notices a scan started elsewhere — another
// tab/session, or a download's own auto-index — not just one this page
// itself kicked off via startScan()/pollWhileIndexing()'s own faster 2s
// loop. 15s is frequent enough to be "global" without hammering the
// endpoint from a page that's otherwise just sitting idle.
setInterval(refreshStatus, 15000);

async function refreshCoverage() {
  try {
    const coverage = await fetchJson("/api/media/face-coverage");
    if (coverage && coverage.detected && coverage.indexed) {
      mediaCoverage = coverage;
    }
  } catch {
    coverageEl.textContent = "";
    return;
  }

  // Whole-library file count, independent of mediaCoverageFilter/search/tag
  // — a limit=1, no-filter call to the same route the grid itself uses
  // (see faceRoutes.js's /media-list: `total` is the library's full file
  // count whenever no search/tag/coverage params are given). Best-effort:
  // on failure the summary just drops the "unscanned" segment instead of
  // blanking a coverage summary we already have.
  let libraryTotal = null;
  try {
    const totalData = await fetchJson("/api/media/media-list?limit=1&offset=0");
    if (typeof totalData.total === "number") libraryTotal = totalData.total;
  } catch {
    // leave libraryTotal null — summary below just omits "unscanned"
  }

  const withFaces = mediaCoverage.detected.length;
  const indexed = mediaCoverage.indexed.length;
  const withoutFaces = Math.max(0, indexed - withFaces);
  const parts = [
    libraryTotal !== null ? `${libraryTotal} total` : `${indexed} indexed`,
    `${withFaces} with faces`,
    `${withoutFaces} without faces`,
  ];
  if (libraryTotal !== null) {
    parts.push(`${Math.max(0, libraryTotal - indexed)} unscanned`);
  }
  coverageEl.textContent = parts.join(" · ");
}

async function loadFavorites() {
  try {
    const data = await fetchJson("/api/media/favorites");
    favoriteUrls = new Set(data.favorites || []);
  } catch {
    favoriteUrls = new Set();
  }
}

async function toggleFav(url) {
  try {
    const data = await fetchJson("/api/media/favorites", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url }),
    });
    if (data.favorited) {
      favoriteUrls.add(url);
    } else {
      favoriteUrls.delete(url);
    }
    if (activeTab === "favorites") {
      await refreshFavMedia(true);
    }
  } catch (err) {
    showToast(`Favorite toggle failed: ${err.message}`, "error");
  }
}

// Passed to openLightbox()'s options.favorite (see lightbox.js) — shared
// across both call sites below since favoriteUrls/toggleFav are already
// page-wide state here, not per-grid.
const lightboxFavoriteOptions = {
  isFavorite: (url) => favoriteUrls.has(url),
  onToggleFavorite: (url) => toggleFav(url),
};

async function refreshMedia(reset = true) {
  const requestId = ++mediaRequestId;
  const offset = reset ? 0 : mediaOffset;
  if (reset && mediaFiles.length === 0) renderGridSkeleton(mediaGrid, 10);
  if (!reset) mediaLoadMoreBtn.disabled = true;
  try {
    const term = encodeURIComponent(photoSearchTerm.trim());
    const tagParam = mediaTagFilter
      ? `&tag=${encodeURIComponent(mediaTagFilter)}`
      : "";
    const coverageParam = mediaCoverageFilter
      ? `&coverage=${encodeURIComponent(mediaCoverageFilter)}`
      : "";
    const sortParam = mediaSort === "date-desc" ? "" : `&sort=${encodeURIComponent(mediaSort)}`;
    const data = await fetchJson(
      `/api/media/media-list?limit=${PAGE_SIZE}&offset=${offset}&search=${term}${tagParam}${coverageParam}${sortParam}`,
    );
    if (requestId !== mediaRequestId) return;
    mediaFiles = reset ? data.files || [] : mediaFiles.concat(data.files || []);
    mediaOffset = offset + (data.files || []).length;
    mediaTotal =
      typeof data.total === "number" ? data.total : mediaFiles.length;
    if (reset) await refreshMediaTags();
    renderMedia();
  } catch (err) {
    if (requestId !== mediaRequestId) return;
    if (reset) mediaFiles = [];
    mediaGrid.innerHTML = "";
    mediaGrid.setAttribute("aria-busy", "false");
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
    const data = await fetchJson("/api/media/tags");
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
  photoSearchTerm = "";
  photoSearchInput.value = "";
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
  mediaTagListEl.innerHTML = "";
  mediaTagListEl.hidden = mediaTags.length === 0;

  const collapsible =
    !mediaTagsExpanded && mediaTags.length > MEDIA_TAG_COLLAPSE_LIMIT;
  const visible = collapsible
    ? mediaTags
        .slice(0, MEDIA_TAG_COLLAPSE_LIMIT)
        .concat(
          mediaTagFilter &&
            !mediaTags
              .slice(0, MEDIA_TAG_COLLAPSE_LIMIT)
              .some((t) => t.tag === mediaTagFilter)
            ? mediaTags.filter((t) => t.tag === mediaTagFilter)
            : [],
        )
    : mediaTags;

  for (const { tag, count } of visible) {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "tag-chip" + (tag === mediaTagFilter ? " active" : "");
    chip.textContent = `${tag} (${count})`;
    chip.title = `${tag} (${count})`; // full text on hover — .tag-chip truncates long tags
    chip.onclick = () => setTagFilter(tag);
    mediaTagListEl.appendChild(chip);
  }

  if (mediaTags.length > MEDIA_TAG_COLLAPSE_LIMIT) {
    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "tag-list-toggle";
    toggle.textContent = mediaTagsExpanded
      ? "Show fewer tags"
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
  { value: null, label: "All" },
  { value: "faces", label: "Has faces" },
  { value: "no-faces", label: "No faces" },
  { value: "unscanned", label: "Unscanned" },
];

function renderMediaCoverageFilterBar() {
  mediaCoverageFilterEl.innerHTML = "";
  for (const { value, label } of MEDIA_COVERAGE_OPTIONS) {
    const chip = document.createElement("button");
    chip.type = "button";
    const isActive = value === mediaCoverageFilter;
    chip.className = "tag-chip" + (isActive ? " active" : "");
    chip.setAttribute("aria-pressed", String(isActive));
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
  mediaTagFilterEl.innerHTML = "";
  mediaTagFilterEl.hidden = !mediaTagFilter;
  if (mediaTagFilterEl.hidden) return;

  const label = document.createElement("span");
  label.textContent = `Filtering by ${mediaTagFilter}`;
  mediaTagFilterEl.appendChild(label);

  const clearBtn = document.createElement("button");
  clearBtn.type = "button";
  clearBtn.textContent = "Clear";
  clearBtn.onclick = () => setTagFilter(null);
  mediaTagFilterEl.appendChild(clearBtn);
}

// Grouping key for a day, from file.createdAt (unix seconds) — mediaFiles
// arrives sorted newest-first by createdAt (see mediaScanner.js), so same-
// day files are always contiguous and a header only needs inserting when
// this key changes from the previous file's.
function mediaDayKey(unixSeconds) {
  if (typeof unixSeconds !== "number" || !Number.isFinite(unixSeconds)) {
    return null;
  }
  const d = new Date(unixSeconds * 1000);
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
}

function formatDayHeader(unixSeconds) {
  try {
    return new Date(unixSeconds * 1000).toLocaleDateString(undefined, {
      weekday: "long",
      month: "short",
      day: "numeric",
      year: "numeric",
    });
  } catch {
    return null;
  }
}

function formatMonthYear(unixSeconds) {
  try {
    return new Date(unixSeconds * 1000).toLocaleDateString(undefined, {
      month: "long",
      year: "numeric",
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
  if (mediaDensity === "compact") return { minWidth: 150, gap: 10 };
  if (mediaDensity === "comfortable") return { minWidth: 260, gap: 18 };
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
  return row.type === "header" ? MEDIA_DEFAULT_ROW_HEIGHT / 6 : MEDIA_DEFAULT_ROW_HEIGHT;
}

// Identifies a row's actual content, not just its position — a header row
// by its label (unique per day), a cards row by its first file's url
// (unique per file, and a row's file composition never changes once built
// except by appending past its end, which doesn't affect earlier rows).
// See mediaRowKeys above for why this matters.
function mediaRowKey(row) {
  return row.type === "header" ? `h:${row.label}` : `c:${row.files[0].url}`;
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
      rows.push({ type: "cards", files: currentRowFiles });
      currentRowFiles = [];
    }
  };
  for (const file of mediaFiles) {
    if (mediaSort !== "name") {
      const dayKey = mediaDayKey(file.createdAt);
      if (dayKey !== null && dayKey !== lastDayKey) {
        flush();
        rows.push({
          type: "header",
          label: formatDayHeader(file.createdAt) || "",
          monthYear: formatMonthYear(file.createdAt) || "",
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
    mediaSpacerTop = document.createElement("div");
    mediaSpacerTop.className = "media-grid-spacer";
  }
  if (!mediaSpacerBottom) {
    mediaSpacerBottom = document.createElement("div");
    mediaSpacerBottom.className = "media-grid-spacer";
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
  if (row.type === "header") {
    const header = document.createElement("div");
    header.className = "media-date-header";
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
    row.type === "header"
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
  if (activeTab !== "photos") return;
  if (mediaResizeRaf) return;
  mediaResizeRaf = requestAnimationFrame(() => {
    mediaResizeRaf = null;
    const columnsBefore = mediaColumnsPerRowCache;
    buildMediaRows();
    renderVisibleMediaRows(mediaColumnsPerRowCache !== columnsBefore);
    updateMediaDateIndicator();
  });
}
window.addEventListener("resize", handleMediaResize, { passive: true });

function renderMedia() {
  clearGridSkeleton(mediaGrid);
  mediaGrid.setAttribute("aria-busy", "false");
  mediaEmptyState.hidden = mediaFiles.length > 0;
  mediaEmptyState.textContent = mediaTagFilter
    ? `No media matches ${mediaTagFilter}.`
    : mediaCoverageFilter
      ? "No media matches the selected coverage filter."
      : "No media files yet — download something or drop files into ROLLCALL_MEDIA_DIR.";

  buildMediaRows();
  renderVisibleMediaRows(true);
  updateMediaDateIndicator();

  mediaLoadMoreBtn.hidden = mediaOffset >= mediaTotal;
  renderMediaTagListBar();
  renderMediaTagFilterBar();
  renderMediaCoverageFilterBar();
  updateMediaBulkBar();
}

// Bulk select (Photos tab only — see the "Select" toggle in its toolbar).
// Backed by the batch-delete endpoint that already existed server-side
// (DELETE /api/media/batch, lib/faceRoutes.js) with no client ever calling
// it; bulk favorite has no batch endpoint, so it just fires the existing
// single-file toggle per selected file that isn't already favorited.
function setMediaSelectMode(on) {
  mediaSelectMode = on;
  if (!on) mediaSelectedUrls.clear();
  mediaSelectToggle.textContent = on ? "Cancel" : "Select";
  mediaSelectToggle.classList.toggle("active", on);
  mediaSelectToggle.setAttribute("aria-pressed", String(on));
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
}

async function bulkDeleteSelectedMedia() {
  const urls = Array.from(mediaSelectedUrls);
  if (!urls.length) return;
  if (
    !window.confirm(
      `Delete ${urls.length} file${urls.length === 1 ? "" : "s"}? This removes them from disk and cannot be undone.`,
    )
  )
    return;
  try {
    const result = await fetchJson("/api/media/batch", {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ urls }),
    });
    const { failedUrls } = partitionBatchDeleteResult(result, urls);
    mediaSelectedUrls = new Set(failedUrls);
    setMediaSelectMode(failedUrls.length > 0);
    await refreshCoverage();
    await refreshMedia();
    if (activeTab === "favorites") await refreshFavMedia(true);
    await refreshPersons();
    if (failedUrls.length) {
      showToast(`${failedUrls.length} file${failedUrls.length === 1 ? "" : "s"} could not be deleted and remain selected.`, "error");
    }
  } catch (err) {
    showToast(`Bulk delete failed: ${err.message}`, "error");
  }
}

async function bulkFavoriteSelectedMedia() {
  // Already-favorited selections are skipped rather than toggled off —
  // this button only ever means "favorite these", never "unfavorite".
  const toFavorite = Array.from(mediaSelectedUrls).filter(
    (url) => !favoriteUrls.has(url),
  );
  if (!toFavorite.length) return;
  const results = await Promise.allSettled(
    toFavorite.map((url) =>
      fetchJson("/api/media/favorites", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url }),
      }).then(() => url),
    ),
  );
  let failed = 0;
  for (const result of results) {
    if (result.status === "fulfilled") favoriteUrls.add(result.value);
    else failed++;
  }
  setMediaSelectMode(false);
  if (failed) showToast(`${failed} file(s) could not be favorited.`, "error");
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
  if (activeTab !== "photos" || mediaSort === "name" || !mediaRows.length) {
    mediaDateIndicatorEl.hidden = true;
    return;
  }
  const gridTop = mediaGrid.getBoundingClientRect().top + window.scrollY;
  const threshold = window.scrollY - gridTop + 80; // roughly the fixed page header's height
  let current = null;
  let acc = 0;
  for (let i = 0; i < mediaRows.length && acc <= threshold; i++) {
    if (mediaRows[i].type === "header") current = mediaRows[i];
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
  "scroll",
  () => {
    if (mediaScrollRaf) return;
    mediaScrollRaf = requestAnimationFrame(() => {
      mediaScrollRaf = null;
      updateMediaDateIndicator();
      if (activeTab === "photos") renderVisibleMediaRows(false);
    });
  },
  { passive: true },
);
window.addEventListener("pagehide", saveBrowseState);

function renderMediaCard(file) {
  const openThisFile = () => {
    const clickedIndex = mediaFiles.indexOf(file);
    openLightbox(mediaFiles, clickedIndex >= 0 ? clickedIndex : 0, {
      favorite: lightboxFavoriteOptions,
      delete: { onDelete: deleteMediaFile },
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

async function refreshFavMedia(reset = true) {
  const requestId = ++favMediaRequestId;
  if (!reset) return;
  if (favoriteMediaFiles.length === 0) renderGridSkeleton(favMediaGrid, 10);
  try {
    const data = await fetchJson("/api/media/favorites/media");
    if (requestId !== favMediaRequestId) return;
    favoriteMediaFiles = data.media || [];
    renderFavTypeFilterBar();
    renderFavSourceFilterOptions();
    renderFavMedia();
  } catch (err) {
    if (requestId !== favMediaRequestId) return;
    favMediaGrid.innerHTML = "";
    favMediaGrid.setAttribute("aria-busy", "false");
    favEmptyState.hidden = false;
    favEmptyState.textContent = `Could not load favorites: ${err.message}`;
  }
}

// One person label per file — the same fallback chain wherever a file
// needs to be grouped, filtered, or sorted "by person": handle first
// (stable, TikTok-unique), then the free-text author name, then a shared
// bucket for files with no author metadata at all (manually-added media).
function favPersonLabel(file) {
  return file.author?.handle || file.author?.name || "Unknown";
}

function favSourceLabel(file) {
  if (!file.sourceUrl) return "Local media";
  const match = String(file.sourceUrl).match(/^https?:\/\/([^/]+)/i);
  return match ? match[1].replace(/^www\./, "") : "Other source";
}

function renderFavPersonFilterOptions() {
  const labels = Array.from(new Set(favoriteMediaFiles.map(favPersonLabel))).sort(
    (a, b) => a.localeCompare(b),
  );
  const current = favPersonFilter || favPersonFilterSelect.value;
  favPersonFilterSelect.innerHTML = "";
  const allOpt = document.createElement("option");
  allOpt.value = "";
  allOpt.textContent = "All people";
  favPersonFilterSelect.appendChild(allOpt);
  for (const label of labels) {
    const opt = document.createElement("option");
    opt.value = label;
    opt.textContent = label;
    favPersonFilterSelect.appendChild(opt);
  }
  // Preserve the selection across a refetch unless it no longer exists in
  // this favorites set (e.g. that person's last favorite got unfavorited).
  favPersonFilterSelect.value = labels.includes(current) ? current : "";
  favPersonFilter = favPersonFilterSelect.value || null;
}

function renderFavSourceFilterOptions() {
  const labels = Array.from(new Set(favoriteMediaFiles.map(favSourceLabel))).sort(
    (a, b) => a.localeCompare(b),
  );
  const current = favSourceFilter || favSourceFilterSelect.value;
  favSourceFilterSelect.innerHTML = "";
  const allOpt = document.createElement("option");
  allOpt.value = "";
  allOpt.textContent = "All sources";
  favSourceFilterSelect.appendChild(allOpt);
  for (const label of labels) {
    const opt = document.createElement("option");
    opt.value = label;
    opt.textContent = label;
    favSourceFilterSelect.appendChild(opt);
  }
  favSourceFilterSelect.value = labels.includes(current) ? current : "";
  favSourceFilter = favSourceFilterSelect.value || null;
}

function favoriteMatchesDate(file) {
  if (!favDateFilter) return true;
  const timestamp = Number(file.createdAt || 0) * 1000;
  const age = Date.now() - timestamp;
  const day = 24 * 60 * 60 * 1000;
  if (favDateFilter === "today") {
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    return timestamp >= start.getTime();
  }
  if (favDateFilter === "week") return age >= 0 && age <= 7 * day;
  if (favDateFilter === "month") return age >= 0 && age <= 30 * day;
  return age > 30 * day;
}

const FAV_TYPE_OPTIONS = [
  { value: null, label: "All" },
  { value: "image", label: "Photos" },
  { value: "video", label: "Videos" },
];

function renderFavTypeFilterBar() {
  favTypeFilterEl.innerHTML = "";
  for (const { value, label } of FAV_TYPE_OPTIONS) {
    const chip = document.createElement("button");
    chip.type = "button";
    const isActive = value === favTypeFilter;
    chip.className = "tag-chip" + (isActive ? " active" : "");
    chip.setAttribute("aria-pressed", String(isActive));
    chip.textContent = label;
    chip.addEventListener("click", () => {
      if (favTypeFilter === value) return;
      favTypeFilter = value;
      saveBrowseState();
      renderFavTypeFilterBar();
      renderFavMedia();
    });
    favTypeFilterEl.appendChild(chip);
  }
}

function getVisibleFavMedia() {
  let list = favoriteMediaFiles;
  if (favTypeFilter) list = list.filter((f) => f.type === favTypeFilter);
  if (favPersonFilter) {
    list = list.filter((f) => favPersonLabel(f) === favPersonFilter);
  }
  if (favSourceFilter) list = list.filter((f) => favSourceLabel(f) === favSourceFilter);
  list = list.filter(favoriteMatchesDate);
  list = list.slice();
  if (favSort === "date-asc") {
    list.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
  } else if (favSort === "person") {
    list.sort((a, b) => favPersonLabel(a).localeCompare(favPersonLabel(b)));
  } else {
    list.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)); // date-desc, the default
  }
  return list;
}

function renderFavMedia() {
  renderFavPersonFilterOptions();
  favVisibleFiles = getVisibleFavMedia();
  favMediaGrid.innerHTML = "";
  favMediaGrid.setAttribute("aria-busy", "false");
  favEmptyState.hidden = favVisibleFiles.length > 0;
  favEmptyState.textContent = favoriteMediaFiles.length
    ? "No favorites match the selected filters."
    : "No favorites yet — click the star on any media card.";
  for (const file of favVisibleFiles) {
    favMediaGrid.appendChild(renderFavMediaCard(file));
  }
}

function renderFavMediaCard(file) {
  const openThisFile = () => {
    const clickedIndex = favVisibleFiles.indexOf(file);
    openLightbox(favVisibleFiles, clickedIndex >= 0 ? clickedIndex : 0, {
      favorite: lightboxFavoriteOptions,
      delete: { onDelete: deleteMediaFile },
    });
  };

  // setTagFilter alone would set mediaTagFilter and refresh the Photos
  // tab's (hidden) grid with no visible effect — switch to it too, same
  // as clicking a tag on the Photos tab itself but from a tab where that
  // grid isn't the one on screen. Sets the filter directly (rather than
  // calling setTagFilter, which also refreshes) so switchTab's own
  // refreshMedia(true) is the only fetch, not two back to back.
  return buildMediaCard(file, {
    onOpen: openThisFile,
    favorite: {
      isFavorite: () => favoriteUrls.has(file.url),
      onToggle: () => toggleFav(file.url),
    },
    onTagClick: (tag) => {
      photoSearchInput.value = "";
      mediaTagFilter = tag;
      switchTab("photos");
    },
  });
}

// ── Duplicates ──
function setDuplicateDefaultSelection() {
  dupSelectedUrls = new Set();
  for (const group of dupGroups) {
    // Only byte-identical files are safe to preselect. Older saved reports
    // omit matchType, so leave those untouched until a current scan replaces
    // them rather than guessing that visual similarity means duplication.
    if (group.files.every((file) => file.matchType === "exact")) {
      for (const file of group.files.slice(1)) dupSelectedUrls.add(file.url);
    }
  }
}

function renderDuplicateScanSummary(data) {
  const skipped = Number(data.skipped) || 0;
  const skippedCopy = skipped ? ` ${skipped} could not be checked.` : "";
  dupScanStatusEl.textContent = `Checked ${data.total} files, found ${dupGroups.length} possible duplicate group${dupGroups.length === 1 ? "" : "s"}.${skippedCopy}`;
  dupScanStatusEl.title = skipped && Array.isArray(data.failedUrls)
    ? data.failedUrls.join("\n")
    : "";
}

function applyDuplicateScanState(data) {
  clearTimeout(dupPollTimer);
  dupPollTimer = null;

  if (data.state === "running") {
    dupScanning = true;
    dupScanBtn.disabled = true;
    const processed = Number(data.processed) || 0;
    const total = Number(data.total) || 0;
    dupScanStatusEl.textContent = `Scanning ${processed}/${total}…`;
    renderDuplicates();
    dupPollTimer = setTimeout(loadDuplicateScanStatus, 750);
    return;
  }

  dupScanning = false;
  dupScanBtn.disabled = false;
  if (data.state === "complete") {
    dupHasScanned = true;
    if (dupLoadedScanAt !== data.scannedAt) {
      dupGroups = data.groups || [];
      dupLoadedScanAt = data.scannedAt || null;
      setDuplicateDefaultSelection();
    }
    renderDuplicateScanSummary(data);
  } else if (data.state === "failed") {
    dupHasScanned = false;
    dupScanStatusEl.textContent = `Scan failed: ${data.error || "Unknown error"}`;
  } else {
    dupHasScanned = false;
    dupGroups = [];
    dupSelectedUrls.clear();
    dupLoadedScanAt = null;
    dupScanStatusEl.textContent = "";
    dupScanStatusEl.title = "";
  }
  renderDuplicates();
}

async function loadDuplicateScanStatus() {
  const requestId = ++dupStatusRequestId;
  try {
    const data = await fetchJson("/api/media/duplicates/status");
    if (requestId !== dupStatusRequestId) return;
    applyDuplicateScanState(data);
  } catch (err) {
    if (requestId !== dupStatusRequestId) return;
    dupScanning = false;
    dupScanBtn.disabled = false;
    dupScanStatusEl.textContent = `Could not load duplicate scan: ${err.message}`;
    renderDuplicates();
  }
}

// User-triggered rather than auto-run on tab open: loading a saved result is
// cheap, while hashing new or changed media remains an explicit action.
async function scanDuplicates() {
  if (dupScanning) return;
  dupScanning = true;
  dupScanBtn.disabled = true;
  dupScanStatusEl.textContent = "Scanning…";
  dupGroups = [];
  dupSelectedUrls.clear();
  dupHasScanned = false;
  dupLoadedScanAt = null;
  renderDuplicates();
  try {
    const data = await fetchJson("/api/media/duplicates/scan", {
      method: "POST",
    });
    applyDuplicateScanState(data);
    await loadDuplicateScanStatus();
  } catch (err) {
    dupScanning = false;
    dupScanBtn.disabled = false;
    dupScanStatusEl.textContent = `Scan failed: ${err.message}`;
    renderDuplicates();
  }
}

function renderDuplicates() {
  dupGroupsEl.innerHTML = "";
  dupEmptyState.hidden = dupScanning || dupGroups.length > 0;
  dupEmptyState.textContent = dupHasScanned
    ? "No duplicates found."
    : "Run a scan to check for duplicate media.";
  for (const group of dupGroups) {
    dupGroupsEl.appendChild(renderDuplicateGroup(group));
  }
  updateDupBulkBar();
}

function renderDuplicateGroup(group) {
  const section = document.createElement("div");
  section.className = "dup-group";

  const heading = document.createElement("h3");
  heading.className = "dup-group-heading";
  const isExact = group.files.every((file) => file.matchType === "exact");
  heading.textContent = isExact
    ? `Exact duplicates (${group.files.length})`
    : `Possible duplicates (${group.files.length})`;
  section.appendChild(heading);

  const strip = document.createElement("div");
  strip.className = "media-grid dup-group-grid";
  for (const file of group.files) {
    strip.appendChild(renderDuplicateCard(file, group));
  }
  section.appendChild(strip);

  return section;
}

function renderDuplicateCard(file, group) {
  const card = document.createElement("div");
  card.className = "media-card";
  card.classList.toggle("selected", dupSelectedUrls.has(file.url));

  const thumb = document.createElement("div");
  thumb.className =
    file.type === "video" ? "media-thumb is-video" : "media-thumb";

  // Always-on checkbox (unlike the Photos tab's toggled select mode) — this
  // whole tab exists to review and clear out duplicates, so there's no
  // "browsing" state that a checkbox would clutter.
  const checkbox = document.createElement("input");
  checkbox.type = "checkbox";
  checkbox.className = "media-select-checkbox";
  checkbox.checked = dupSelectedUrls.has(file.url);
  checkbox.setAttribute("aria-label", "Select this file for bulk delete");
  checkbox.addEventListener("click", (e) => e.stopPropagation());
  checkbox.addEventListener("change", () => {
    if (checkbox.checked) dupSelectedUrls.add(file.url);
    else dupSelectedUrls.delete(file.url);
    card.classList.toggle("selected", checkbox.checked);
    updateDupBulkBar();
  });
  thumb.appendChild(checkbox);

  if (file.type === "video") {
    const video = document.createElement("video");
    video.src = file.url;
    video.preload = "metadata";
    video.muted = true;
    video.playsInline = true;
    wireHoverPlay(video);
    thumb.appendChild(video);
  } else {
    const img = document.createElement("img");
    img.src = file.url;
    img.alt = file.url;
    img.loading = "lazy";
    thumb.appendChild(img);
  }
  thumb.addEventListener("click", () => {
    checkbox.checked = !checkbox.checked;
    checkbox.dispatchEvent(new Event("change"));
  });
  card.appendChild(thumb);

  // An exact match is a full-file SHA-256 match. Similarity is retained only
  // for legacy reports, whose looser visual dHash result is not deletion-safe.
  if (typeof file.similarity === "number") {
    const similarity = document.createElement("div");
    similarity.className = "dup-similarity";
    similarity.textContent = file.matchType === "exact"
      ? "Exact file match"
      : `${file.similarity}% visual similarity`;
    card.appendChild(similarity);
  }

  const row = document.createElement("div");
  row.className = "media-row";
  const keepBtn = document.createElement("button");
  keepBtn.type = "button";
  keepBtn.className = "media-delete-btn";
  keepBtn.textContent = "Keep this one";
  keepBtn.title = "Select every other exact duplicate in this group for delete, deselect this one";
  keepBtn.onclick = () => keepOnlyThisDuplicate(file, group);
  row.appendChild(keepBtn);
  const deleteBtn = document.createElement("button");
  deleteBtn.className = "danger media-delete-btn";
  deleteBtn.textContent = "Delete";
  deleteBtn.title = "Delete just this file";
  deleteBtn.onclick = () => deleteDuplicateFile(file.url, group);
  row.appendChild(deleteBtn);
  card.appendChild(row);

  return card;
}

// One-click "keep this, flag the rest" — the common case (one clearly-best
// copy, the others are reposts/re-encodes to clear out) shouldn't need
// toggling N-1 checkboxes by hand every time. Only touches this group's own
// files' selection state, not the whole dupSelectedUrls set.
function keepOnlyThisDuplicate(keepFile, group) {
  for (const file of group.files) {
    if (file.url === keepFile.url) dupSelectedUrls.delete(file.url);
    else dupSelectedUrls.add(file.url);
  }
  renderDuplicates();
}

function updateDupBulkBar() {
  // Drop selections for files no longer in any group — a rescan replaces
  // dupGroups outright, so a stale selection from before would otherwise
  // keep counting files that aren't even shown anymore.
  const currentUrls = new Set(dupGroups.flatMap((g) => g.files.map((f) => f.url)));
  for (const url of dupSelectedUrls) {
    if (!currentUrls.has(url)) dupSelectedUrls.delete(url);
  }
  const n = dupSelectedUrls.size;
  dupBulkBarEl.hidden = n === 0;
  dupBulkCountEl.textContent = `${n} selected`;
}

// Same confirm+DELETE flow as deleteMediaFile, but also drops the file out
// of the in-memory group (and the whole group once only one file is left in
// it — a "duplicate" of nothing) so the Duplicates tab doesn't need a full
// rescan just to reflect a delete it already knows about.
async function deleteDuplicateFile(url, group) {
  const label = decodeURIComponent(url.split("/").pop() || url);
  if (
    !window.confirm(
      `Delete "${label}"? This removes the file from disk and cannot be undone.`,
    )
  )
    return;
  try {
    await fetchJson("/api/media/media", {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url }),
    });
    group.files = group.files.filter((f) => f.url !== url);
    dupSelectedUrls.delete(url);
    if (group.files.length < 2) {
      dupGroups = dupGroups.filter((g) => g.id !== group.id);
    }
    renderDuplicates();
    await refreshCoverage();
    await refreshMedia();
    if (activeTab === "favorites") await refreshFavMedia(true);
    await refreshPersons();
  } catch (err) {
    showToast(`Delete failed: ${err.message}`, "error");
  }
}

// Bulk counterpart to deleteDuplicateFile above — same batch-delete endpoint
// the Photos tab's bulk delete already uses (DELETE /api/media/batch).
async function bulkDeleteSelectedDuplicates() {
  const urls = Array.from(dupSelectedUrls);
  if (!urls.length) return;
  if (
    !window.confirm(
      `Delete ${urls.length} file${urls.length === 1 ? "" : "s"}? This removes them from disk and cannot be undone.`,
    )
  )
    return;
  try {
    const result = await fetchJson("/api/media/batch", {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ urls }),
    });
    const { deletedUrls, failedUrls } = partitionBatchDeleteResult(result, urls);
    const deleted = new Set(deletedUrls);
    for (const group of dupGroups) {
      group.files = group.files.filter((f) => !deleted.has(f.url));
    }
    dupGroups = dupGroups.filter((g) => g.files.length > 1);
    dupSelectedUrls = new Set(failedUrls);
    renderDuplicates();
    await refreshCoverage();
    await refreshMedia();
    if (activeTab === "favorites") await refreshFavMedia(true);
    await refreshPersons();
    if (failedUrls.length) {
      showToast(`${failedUrls.length} file${failedUrls.length === 1 ? "" : "s"} could not be deleted and remain selected.`, "error");
    }
  } catch (err) {
    showToast(`Bulk delete failed: ${err.message}`, "error");
  }
}

async function refreshPersons(reset = true) {
  const offset = reset ? 0 : personsOffset;
  const requestId = ++personsRequestId;
  if (reset && persons.length === 0) renderGridSkeleton(grid, 10);
  if (!reset) personsLoadMoreBtn.disabled = true;
  try {
    const term = encodeURIComponent(searchTerm.trim());
    const minCount = hideSinglesCheckbox.checked ? "&minCount=2" : "";
    const favoritesOnly = favoritesOnlyCheckbox.checked ? "&favoritesOnly=true" : "";
    const sort = personsSortSelect.value ? `&sort=${personsSortSelect.value}` : "";
    const [data] = await Promise.all([
      fetchJson(
        `/api/media/persons?limit=${PAGE_SIZE}&offset=${offset}&search=${term}${minCount}${favoritesOnly}${sort}`,
      ),
      reset ? refreshAllPersonNames() : Promise.resolve(),
    ]);
    if (requestId !== personsRequestId) return;
    persons = reset ? data.persons || [] : persons.concat(data.persons || []);
    personsOffset = offset + (data.persons || []).length;
    personsTotal = typeof data.total === "number" ? data.total : persons.length;
    renderPersons();
  } catch (err) {
    if (requestId !== personsRequestId) return;
    statusBar.classList.add("error");
    statusBar.textContent = `Could not load persons: ${err.message}`;
    grid.setAttribute("aria-busy", "false");
  } finally {
    if (requestId === personsRequestId) personsLoadMoreBtn.disabled = false;
  }
}

let personNamesRequestId = 0;

async function refreshAllPersonNames() {
  const requestId = ++personNamesRequestId;
  try {
    const data = await fetchJson("/api/media/persons-names");
    if (requestId !== personNamesRequestId) return;
    allPersonNames = data.persons || [];
  } catch {
    // Non-fatal — the merge dropdown just falls back to whatever it had
    // (possibly stale/incomplete), rather than blocking the page.
  }
}

// One shared <datalist> of every person in the library, backing every
// card's "Merge into…" input — a library can hold hundreds of persons (a
// plain <select> with hundreds of <option>s per card is unusable, same
// problem person.js's "Move to…" picker had before it was fixed). Unlike
// that picker (one page, one excluded "current" person), this page renders
// many cards at once, each needing to exclude a different id (itself) —
// so this list includes everyone, and each card's own change handler
// rejects a resolved id that matches its own person instead.
const MERGE_DATALIST_ID = "person-merge-options";
let mergeNameToId = new Map();

function buildMergeDatalist() {
  const seenNames = new Set();
  const dupNames = new Set();
  for (const other of allPersonNames) {
    const name = other.name || other.id;
    if (seenNames.has(name)) dupNames.add(name);
    seenNames.add(name);
  }

  let datalist = document.getElementById(MERGE_DATALIST_ID);
  if (!datalist) {
    datalist = document.createElement("datalist");
    datalist.id = MERGE_DATALIST_ID;
    document.body.appendChild(datalist);
  }
  datalist.innerHTML = "";
  mergeNameToId = new Map();
  for (const other of allPersonNames) {
    const name = other.name || other.id;
    // Same disambiguation as person.js's buildMoveDatalist — two persons
    // can share a display name, so a plain label would silently resolve
    // to whichever was inserted into the map last.
    let label = dupNames.has(name) ? `${name} (${other.id.slice(-6)})` : name;
    // A single bump isn't guaranteed unique either (a free-text person name
    // can coincidentally match one) — keep going until it actually is, same
    // fix as person.js's buildHeaderMergeDatalist/buildMoveDatalist.
    while (mergeNameToId.has(label)) label = `${label} (${other.id})`;
    mergeNameToId.set(label, other.id);
    const opt = document.createElement("option");
    opt.value = label;
    datalist.appendChild(opt);
  }
}

let duplicateSuggestionsRequestId = 0;

// A review queue, rather than a collapsed aside on People: it gives likely
// duplicates a dedicated decision surface while leaving routine browsing
// uncluttered. "Keep separate" is persisted by the server with the index.
async function loadDuplicateSuggestions() {
  const requestId = ++duplicateSuggestionsRequestId;
  try {
    const { suggestions } = await fetchJson("/api/media/duplicate-persons");
    if (requestId !== duplicateSuggestionsRequestId) return; // superseded by a newer call
    renderDuplicateSuggestions(suggestions || []);
  } catch {
    if (requestId !== duplicateSuggestionsRequestId) return;
    // Non-fatal — a failure to fetch review suggestions should not make the
    // people grid unusable. The empty copy stays deliberately neutral.
    renderDuplicateSuggestions([]);
  }
}

function renderDuplicateSuggestions(suggestions) {
  const visible = suggestions;
  duplicateSuggestionsList.innerHTML = "";
  duplicateSuggestionsSection.hidden = visible.length === 0;
  reviewEmptyState.hidden = visible.length !== 0;
  reviewCount.hidden = visible.length === 0;
  reviewCount.textContent = String(visible.length);
  reviewCount.setAttribute(
    "aria-label",
    `${visible.length} possible duplicate${visible.length === 1 ? "" : "s"} to review`,
  );

  for (const s of visible) {
    const row = document.createElement("div");
    row.className = "duplicate-suggestion-row";

    const imgA = document.createElement("img");
    imgA.src = s.personA.faceUrl || "";
    imgA.alt = s.personA.name;
    const imgB = document.createElement("img");
    imgB.src = s.personB.faceUrl || "";
    imgB.alt = s.personB.name;

    const names = document.createElement("span");
    names.className = "duplicate-suggestion-names";
    names.textContent = `${s.personA.name} ↔ ${s.personB.name}`;

    const confidence = document.createElement("span");
    confidence.className = "duplicate-suggestion-confidence";
    confidence.textContent = `${Math.round(s.confidence * 100)}% match · ${s.personA.faceCount} vs ${s.personB.faceCount} faces`;

    const mergeA = document.createElement("button");
    mergeA.type = "button";
    mergeA.textContent = `Keep ${s.personA.name}`;
    mergeA.title = `Merge ${s.personB.name} into ${s.personA.name}`;
    mergeA.addEventListener("click", async () => {
      await mergePerson(s.personB.id, s.personA.id);
      loadDuplicateSuggestions();
    });
    const mergeB = document.createElement("button");
    mergeB.type = "button";
    mergeB.textContent = `Keep ${s.personB.name}`;
    mergeB.title = `Merge ${s.personA.name} into ${s.personB.name}`;
    mergeB.addEventListener("click", async () => {
      await mergePerson(s.personA.id, s.personB.id);
      loadDuplicateSuggestions();
    });

    const dismissBtn = document.createElement("button");
    dismissBtn.type = "button";
    dismissBtn.textContent = "Keep separate";
    dismissBtn.addEventListener("click", async () => {
      try {
        await fetchJson("/api/media/duplicate-persons/dismiss", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ personAId: s.personA.id, personBId: s.personB.id }),
        });
        loadDuplicateSuggestions();
      } catch (err) {
        showToast(`Could not save review decision: ${err.message}`, "error");
      }
    });

    row.append(imgA, imgB, names, confidence, mergeA, mergeB, dismissBtn);
    duplicateSuggestionsList.appendChild(row);
  }
}

function renderPersons() {
  buildMergeDatalist();
  grid.innerHTML = "";
  grid.setAttribute("aria-busy", "false");
  emptyState.hidden = persons.length > 0;
  emptyState.textContent =
    personsTotal === 0
      ? searchTerm.trim() || hideSinglesCheckbox.checked || favoritesOnlyCheckbox.checked
        ? "No persons match the current filters."
        : "No persons indexed yet. Add media from the Library tab."
      : "No persons match your search.";

  for (const person of persons) {
    grid.appendChild(renderPersonCard(person));
  }

  personsLoadMoreBtn.hidden = personsOffset >= personsTotal;
}

function renderPersonCard(person) {
  const card = document.createElement("div");
  card.className = "person-card";

  const img = document.createElement("img");
  img.src = person.faceUrl || "";
  img.alt = person.name || person.id;
  img.loading = "lazy";
  img.tabIndex = 0;
  img.setAttribute("role", "button");
  img.title = `View all media for ${person.name || person.id}`;
  const openDetail = () => {
    saveBrowseState();
    window.location.href = `/person.html?id=${encodeURIComponent(person.id)}`;
  };
  img.addEventListener("click", openDetail);
  img.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      openDetail();
    }
  });
  card.appendChild(img);

  // Corner badge, not gated behind opening person.html or the "Favorites
  // only" toolbar filter — visible at a glance in the normal grid, same
  // idea as the media grid's own per-file ★ (see toggleFav()) but for a
  // whole person.
  const favBtn = document.createElement("button");
  favBtn.type = "button";
  favBtn.className = "person-fav-btn";
  const setFavBtnState = (favorited) => {
    favBtn.setAttribute("aria-pressed", String(favorited));
    favBtn.textContent = favorited ? "★" : "☆";
    favBtn.title = favorited
      ? `Remove ${person.name || person.id} from favorites`
      : `Favorite ${person.name || person.id}`;
  };
  setFavBtnState(Boolean(person.favorite));
  favBtn.addEventListener("click", (e) => {
    e.stopPropagation(); // sits over the image, which opens the detail page on click
    togglePersonFavorite(person.id, setFavBtnState);
  });
  card.appendChild(favBtn);

  // Name sits as plain text until the pencil is clicked — same rename-in-
  // place idea as person.js's #person-rename-row, so the always-visible
  // input+Save that used to live on every idle card is gone.
  const nameRow = document.createElement("div");
  nameRow.className = "name-row";

  const nameLabel = document.createElement("span");
  nameLabel.className = "person-card-name";
  nameLabel.textContent = person.name || person.id;
  nameRow.appendChild(nameLabel);

  const renameBtn = document.createElement("button");
  renameBtn.type = "button";
  renameBtn.className = "rename-btn";
  renameBtn.title = `Rename ${person.name || person.id}`;
  renameBtn.setAttribute("aria-label", `Rename ${person.name || person.id}`);
  renameBtn.innerHTML = "&#9998;";
  nameRow.appendChild(renameBtn);

  card.appendChild(nameRow);

  const renameRow = document.createElement("div");
  renameRow.className = "name-row";
  renameRow.hidden = true;

  const nameInput = document.createElement("input");
  nameInput.type = "text";
  nameInput.value = person.name || "";
  nameInput.placeholder = person.id;
  renameRow.appendChild(nameInput);

  const saveBtn = document.createElement("button");
  saveBtn.textContent = "Save";
  saveBtn.onclick = () => renamePerson(person.id, nameInput.value);
  renameRow.appendChild(saveBtn);

  const cancelBtn = document.createElement("button");
  cancelBtn.type = "button";
  cancelBtn.textContent = "Cancel";
  cancelBtn.onclick = () => {
    nameInput.value = person.name || "";
    renameRow.hidden = true;
    nameRow.hidden = false;
  };
  renameRow.appendChild(cancelBtn);

  renameBtn.addEventListener("click", () => {
    nameRow.hidden = true;
    renameRow.hidden = false;
    nameInput.focus();
    nameInput.select();
  });
  nameInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") saveBtn.onclick();
    else if (e.key === "Escape") cancelBtn.onclick();
  });

  card.appendChild(renameRow);

  const footer = document.createElement("div");
  footer.className = "person-card-footer";

  const meta = document.createElement("div");
  meta.className = "person-meta";
  const confidenceValue =
    typeof person.confidence === "number"
      ? `${Math.round(person.confidence * 100)}%`
      : "—";
  const faceCountEl = document.createElement("span");
  faceCountEl.textContent = `${person.count} face${person.count === 1 ? "" : "s"}`;
  meta.appendChild(faceCountEl);

  const confidenceEl = document.createElement("span");
  confidenceEl.textContent = `confidence ${confidenceValue}`;
  // How tightly this person's own faces cluster together, not how sure we
  // are this is the right person — see computeClusterConfidence() in
  // lib/faceIndexer.js (distance from each face to the person's centroid,
  // mapped to 0-1).
  confidenceEl.title =
    "How closely this person's detected faces resemble each other, not how sure we are this is the right person.";
  meta.appendChild(confidenceEl);
  footer.appendChild(meta);

  // Merge/delete are rare, destructive-ish actions — tucked behind a "⋯"
  // menu instead of sitting exposed on every card (the old always-visible
  // "Merge into…" datalist input was a stray-tab/scroll misfire waiting to
  // happen). Closed by default; closeOpenCardMenu() below (wired to the
  // document) closes it on an outside click or Escape.
  const moreBtn = document.createElement("button");
  moreBtn.type = "button";
  moreBtn.className = "person-more-btn";
  moreBtn.title = `More actions for ${person.name || person.id}`;
  moreBtn.setAttribute("aria-label", `More actions for ${person.name || person.id}`);
  moreBtn.setAttribute("aria-haspopup", "true");
  moreBtn.setAttribute("aria-expanded", "false");
  moreBtn.textContent = "⋯";
  footer.appendChild(moreBtn);

  card.appendChild(footer);

  const actions = document.createElement("div");
  actions.className = "person-actions";
  actions.hidden = true;
  // Without this, a click landing inside the menu (typing into mergeInput,
  // clicking Delete) would bubble to the document-level listener below and
  // close the menu out from under it before its own handler even ran.
  actions.addEventListener("click", (e) => e.stopPropagation());

  const mergeInput = document.createElement("input");
  mergeInput.type = "text";
  mergeInput.placeholder = "Merge into…";
  mergeInput.setAttribute("list", MERGE_DATALIST_ID);
  mergeInput.setAttribute("aria-label", `Merge ${person.name || person.id} into another person`);
  // Same shape as person.js's "Move to…" input: fires only once the typed
  // text resolves to a real (and different) person, so mid-typing
  // keystrokes never trigger it — merging someone into themselves is
  // meaningless, so that resolves but is treated the same as unresolved.
  mergeInput.addEventListener("change", () => {
    const targetId = mergeNameToId.get(mergeInput.value);
    if (targetId && targetId !== person.id) mergePerson(person.id, targetId);
    else mergeInput.value = "";
  });
  actions.appendChild(mergeInput);

  const deleteBtn = document.createElement("button");
  deleteBtn.textContent = "Delete";
  deleteBtn.className = "danger";
  deleteBtn.onclick = () => deletePerson(person.id, person.name || person.id);
  actions.appendChild(deleteBtn);

  card.appendChild(actions);

  moreBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    const opening = actions.hidden;
    closeOpenCardMenu();
    if (opening) {
      actions.hidden = false;
      moreBtn.setAttribute("aria-expanded", "true");
      openCardMenu = { actions, moreBtn };
    }
  });

  return card;
}

// Only one card menu (the "⋯" merge/delete popover) is ever open at a
// time — opening a new one, clicking anywhere outside, or Escape all close
// whichever one is currently open.
let openCardMenu = null;
function closeOpenCardMenu() {
  if (!openCardMenu) return;
  openCardMenu.actions.hidden = true;
  openCardMenu.moreBtn.setAttribute("aria-expanded", "false");
  openCardMenu = null;
}
document.addEventListener("click", closeOpenCardMenu);
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") closeOpenCardMenu();
});

async function renamePerson(id, name) {
  const trimmed = name.trim();
  if (!trimmed) return;
  try {
    await fetchJson(`/api/media/persons/${encodeURIComponent(id)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: trimmed }),
    });
    await refreshPersons();
  } catch (err) {
    showToast(`Rename failed: ${err.message}`, "error");
  }
}

// Toggle-only, same contract as PATCH /persons/:id documents (the
// `favorite` value itself is ignored, only its presence matters) — mirrors
// person.js's togglePersonFavorite() but updates the calling card's own
// button in place instead of a single page-level one.
async function togglePersonFavorite(id, onDone) {
  try {
    const result = await fetchJson(`/api/media/persons/${encodeURIComponent(id)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ favorite: true }),
    });
    onDone(result.favorite);
    // Only refetches when the "Favorites only" filter is on — unfavoriting
    // a card there should drop it from view; otherwise the star flipping
    // in place (onDone above) is the only visible change needed.
    if (favoritesOnlyCheckbox.checked) await refreshPersons();
  } catch (err) {
    showToast(`Could not update favorite: ${err.message}`, "error");
  }
}

async function mergePerson(sourceId, targetId) {
  if (
    !window.confirm(
      "Merge this person into the selected one? This cannot be undone.",
    )
  ) {
    renderPersons();
    return;
  }
  try {
    await fetchJson(`/api/media/persons/${encodeURIComponent(sourceId)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mergeInto: targetId }),
    });
    await refreshPersons();
  } catch (err) {
    showToast(`Merge failed: ${err.message}`, "error");
  }
}

async function deletePerson(id, label) {
  if (!window.confirm(`Delete "${label}"? This cannot be undone.`)) return;
  try {
    await fetchJson(`/api/media/persons/${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
    await refreshPersons();
  } catch (err) {
    showToast(`Delete failed: ${err.message}`, "error");
  }
}

// Returns true only once the file is actually gone — the lightbox's own
// delete shortcut (lightbox.js's options.delete.onDelete) needs that to
// know whether to advance/close, versus a cancelled confirm() or a failed
// request where nothing actually changed.
async function deleteMediaFile(url) {
  const label = decodeURIComponent(url.split("/").pop() || url);
  if (
    !window.confirm(
      `Delete "${label}"? This removes the file from disk and cannot be undone.`,
    )
  )
    return false;
  try {
    await fetchJson("/api/media/media", {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url }),
    });
    await refreshCoverage();
    await refreshMedia();
    if (activeTab === "favorites") await refreshFavMedia(true);
    await refreshPersons();
    return true;
  } catch (err) {
    showToast(`Delete failed: ${err.message}`, "error");
    return false;
  }
}

async function startScan() {
  scanBtn.disabled = true;
  try {
    const result = await fetchJson("/api/media/index-faces", {
      method: "POST",
    });
    statusBar.textContent = `Indexing started: ${result.total} files queued…`;
    pollWhileIndexing();
  } catch (err) {
    showToast(`Could not start indexing: ${err.message}`, "error");
    scanBtn.disabled = false;
  }
}

let addMediaPreviouslyFocused = null;
const addMediaBackgroundState = new Map();

function setAddMediaBackgroundInert(isInert) {
  // Most page content is a direct body child, while the explicit lookups
  // also cover the lightweight DOM used by frontend tests. Preserve an
  // existing aria-hidden value rather than assuming this dialog owns it.
  const background = new Set([
    ...document.body.children,
    document.getElementById("sidebar"),
    document.getElementById("sidebar-backdrop"),
    document.getElementById("main-content"),
  ]);
  background.delete(addMediaDialog);

  for (const element of background) {
    if (!element) continue;
    if (isInert) {
      if (!addMediaBackgroundState.has(element)) {
        addMediaBackgroundState.set(element, {
          inert: Boolean(element.inert),
          ariaHidden: element.getAttribute("aria-hidden"),
        });
      }
      element.inert = true;
      element.setAttribute("aria-hidden", "true");
    } else {
      const previousState = addMediaBackgroundState.get(element);
      if (!previousState) continue;
      element.inert = previousState.inert;
      const previousAriaHidden = previousState.ariaHidden;
      if (previousAriaHidden === null || previousAriaHidden === undefined) {
        element.removeAttribute("aria-hidden");
      } else {
        element.setAttribute("aria-hidden", previousAriaHidden);
      }
    }
  }
  if (!isInert) addMediaBackgroundState.clear();
}

function trapAddMediaDialogFocus(event) {
  if (event.key !== "Tab") return;
  const focusable = [...addMediaDialog.querySelectorAll(
    'button:not(:disabled), input:not(:disabled), select:not(:disabled), [tabindex]:not([tabindex="-1"])',
  )].filter((element) => !element.hidden && element.getAttribute("aria-hidden") !== "true");
  if (!focusable.length) {
    event.preventDefault();
    return;
  }

  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first.focus();
  }
}

function openAddMediaDialog() {
  addMediaPreviouslyFocused = document.activeElement;
  addMediaDialog.hidden = false;
  setAddMediaBackgroundInert(true);
  // A pasted link is the quickest common path; focus it without requiring a
  // mouse trip into the dialog.
  downloadUrlInput.focus();
}

function closeAddMediaDialog() {
  if (addMediaDialog.hidden) return;
  addMediaDialog.hidden = true;
  setAddMediaBackgroundInert(false);
  addMediaPreviouslyFocused?.focus();
  addMediaPreviouslyFocused = null;
}

// Which status element to report indexing completion/failure to — the
// single-download flow's downloadStatus, or the whole-profile flow's
// downloadProfileStatus — whichever one's download kicked off this
// indexing run. null when no download-triggered indexing is pending (a
// plain "Scan & index media" click never sets this, so pollWhileIndexing
// just leaves the persons/media grids refreshed with no status text to
// touch).
let pendingIndexingStatusEl = null;
const MAX_STATUS_FETCH_RETRIES = 5;

async function pollWhileIndexing(staleRetries = 0) {
  const status = await refreshStatus();
  if (status === null) {
    if (staleRetries >= MAX_STATUS_FETCH_RETRIES) {
      scanBtn.disabled = false;
      if (pendingIndexingStatusEl) {
        const statusEl = pendingIndexingStatusEl;
        pendingIndexingStatusEl = null;
        statusEl.classList.add("error");
        statusEl.textContent =
          "Could not confirm indexing finished — check status above.";
      }
      return;
    }
    setTimeout(() => pollWhileIndexing(staleRetries + 1), 2000);
    return;
  }
  if (status.running) {
    setTimeout(() => pollWhileIndexing(), 2000);
    return;
  }
  scanBtn.disabled = false;
  await refreshCoverage();
  await refreshPersons();
  await refreshMedia();
  if (pendingIndexingStatusEl) {
    const statusEl = pendingIndexingStatusEl;
    pendingIndexingStatusEl = null;
    if (status.error) {
      statusEl.classList.add("error");
      statusEl.textContent = `Indexing failed: ${status.error}`;
    } else {
      statusEl.classList.remove("error");
      statusEl.classList.add("success");
      statusEl.textContent = "Indexing complete — see persons below.";
    }
  }
}

async function startDownload() {
  const url = downloadUrlInput.value.trim();
  if (!url) return;
  downloadBtn.disabled = true;
  downloadStatus.classList.remove("error", "success");
  downloadStatus.textContent = "Downloading…";
  try {
    const quality = downloadQualitySelect.value || undefined;
    const result = await fetchJson("/tiktok/download", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url, quality }),
    });
    const count = result.files?.length || 0;
    downloadStatus.classList.add("success");
    downloadStatus.textContent = `Saved ${count} file${count === 1 ? "" : "s"}, indexing…`;
    downloadUrlInput.value = "";
    pendingIndexingStatusEl = downloadStatus;
    await refreshMedia();
    pollWhileIndexing();
  } catch (err) {
    downloadStatus.classList.add("error");
    downloadStatus.textContent = `Download failed: ${err.message}`;
  } finally {
    downloadBtn.disabled = false;
  }
}

// Polled every second while a POST /tiktok/download-profile is in flight
// — from startProfileDownload() below (the People/Library tab's own
// "Download profile" bar) and from downloadFollowingProfile() (the
// Following tab's per-card one, same endpoint) — against GET /tiktok/
// download-profile/status (lib/tiktokRoutes.js's downloadProgress). The
// POST itself still blocks server-side until every video's been
// attempted, this just gives the wait a real "N of M" instead of a
// static "Downloading…" the whole time. `progressEl` is optional — only
// the People/Library bar has a <progress> element to drive; the
// Following cards get the same text detail without one, rather than
// growing per-card markup for it. Silently does nothing on a missed poll
// (network blip) — the POST's own result is still what actually reports
// success/failure when it lands. `isActive` is a zero-arg callback the
// caller flips to false the moment its own POST resolves, before writing
// the final result text — otherwise a poll already in flight at that
// exact moment could land afterward and clobber that final text back to
// a half-finished "N/M downloaded" line.
async function pollDownloadProfileProgress(statusEl, progressEl, isActive) {
  try {
    const progress = await fetchJson("/tiktok/download-profile/status");
    if (!isActive() || !progress.running) return;
    if (progressEl) {
      progressEl.hidden = false;
      progressEl.max = progress.total;
      progressEl.value = progress.done;
    }
    statusEl.textContent =
      `Downloading @${progress.username}'s profile… ${progress.done}/${progress.total}` +
      ` (${progress.downloaded} new, ${progress.skipped} skipped` +
      (progress.failed ? `, ${progress.failed} failed` : "") +
      ")";
  } catch {
    // See comment above — next tick just tries again.
  }
}

// "Recent runs" panel, backed by GET /tiktok/download-history
// (lib/tiktokRoutes.js's in-memory downloadHistory ring buffer, newest
// first) — covers both a manual "Download profile" click and a
// cron-triggered /download-favorites tick, since neither shows up
// anywhere else once its own request/poll cycle ends.
function formatDownloadHistoryEntry(run) {
  const when = new Date(run.startedAt).toLocaleString();
  const who = run.trigger === "favorites" ? run.username : `@${run.username}`;
  let outcome =
    `${run.downloaded} new, ${run.skipped} skipped` +
    (run.failed ? `, ${run.failed} failed` : "");
  if (run.error) outcome += ` — ${run.error}`;
  return `${when} — ${who}: ${outcome}`;
}

function renderDownloadHistory(runs) {
  downloadHistoryList.innerHTML = "";
  if (!runs.length) {
    const li = document.createElement("li");
    li.textContent = "No runs yet.";
    downloadHistoryList.appendChild(li);
    return;
  }
  for (const run of runs) {
    const li = document.createElement("li");
    li.textContent = formatDownloadHistoryEntry(run);
    if (!run.ok) li.classList.add("failed");
    downloadHistoryList.appendChild(li);
  }
}

async function toggleDownloadHistory() {
  const opening = downloadHistoryList.hidden;
  downloadHistoryList.hidden = !opening;
  if (!opening) return;
  try {
    const { runs } = await fetchJson("/tiktok/download-history");
    renderDownloadHistory(runs);
  } catch (err) {
    downloadHistoryList.innerHTML = "";
    const li = document.createElement("li");
    li.textContent = `Couldn't load run history: ${err.message}`;
    li.classList.add("failed");
    downloadHistoryList.appendChild(li);
  }
}

// "Download this whole profile" — backed by POST /tiktok/download-profile
// (lib/tiktokRoutes.js), which fetches one page of the account's recent
// posts and downloads whichever aren't already in the library. The request
// blocks server-side until every video's been attempted (same pacing as
// /tiktok/refresh-meta), so this can take a while for a busy account —
// pollDownloadProfileProgress() above fills the wait with real counts
// instead of a static message.
async function startProfileDownload() {
  const username = downloadProfileUsernameInput.value.trim();
  if (!username) return;
  downloadProfileBtn.disabled = true;
  downloadProfileStatus.classList.remove("error", "success");
  downloadProfileStatus.textContent = `Downloading @${username}'s profile…`;
  let pollActive = true;
  const progressTimer = setInterval(
    () => pollDownloadProfileProgress(downloadProfileStatus, downloadProfileProgress, () => pollActive),
    1000,
  );
  try {
    const quality = downloadQualitySelect.value || undefined;
    const result = await fetchJson("/tiktok/download-profile", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, quality }),
    });
    pollActive = false; // before writing the result below — see pollDownloadProfileProgress's own comment
    downloadProfileStatus.classList.add("success");
    downloadProfileStatus.textContent = `@${result.username}: downloaded ${result.downloaded}, skipped ${result.skipped} already-saved${result.failed.length ? `, ${result.failed.length} failed` : ""}.`;
    if (result.downloaded > 0) {
      pendingIndexingStatusEl = downloadProfileStatus;
      await refreshMedia();
      pollWhileIndexing();
    }
  } catch (err) {
    pollActive = false;
    downloadProfileStatus.classList.add("error");
    downloadProfileStatus.textContent = `Profile download failed: ${err.message}`;
  } finally {
    clearInterval(progressTimer);
    downloadProfileProgress.hidden = true;
    downloadProfileBtn.disabled = false;
  }
}

// ── Following ──
// GET /tiktok/following (lib/tiktokRoutes.js) — who a TikTok account
// follows, via tikwmapi.com's paid /user/following. That API's own
// `cursor` param is confirmed a no-op (see fetchFollowingViaTikwmApi's
// docstring), so there's no real page token to walk — "Load more" instead
// re-requests the *same* call with a bigger `?count=` and the response
// replaces followingUsers wholesale rather than appending a new page.
// `reset` clears back down to FOLLOWING_PAGE_SIZE (a fresh "Load
// following" click, or the first tab-open); otherwise this grows the
// requested count by one more page's worth.
const FOLLOWING_PAGE_SIZE = 30;
function loadFollowingHandlePreference() {
  try {
    return localStorage.getItem(FOLLOWING_HANDLE_STORAGE_KEY) || "";
  } catch {
    return "";
  }
}

function saveFollowingHandlePreference(handle) {
  try {
    if (handle) localStorage.setItem(FOLLOWING_HANDLE_STORAGE_KEY, handle);
  } catch {
    // ignore — preference just won't persist across reloads
  }
}

async function loadFollowing(reset) {
  if (followingLoading) return;
  followingLoading = true;
  followingLoadBtn.disabled = true;
  followingMoreBtn.disabled = true;
  let requestedCount = followingCount;
  if (reset) {
    // An empty box on first visit falls back to the last handle a load
    // actually succeeded for (see the save below), rather than always
    // hitting the server's own hardcoded default — a returning user
    // shouldn't have to retype the handle they were just looking at.
    if (!followingUsernameInput.value.trim()) {
      followingUsernameInput.value = loadFollowingHandlePreference();
    }
    followingUsername = followingUsernameInput.value.trim();
    requestedCount = FOLLOWING_PAGE_SIZE;
    // Clear the old handle's cards before the request, not just on
    // success — a failed reset (typo'd username, API error) must not
    // leave the previous handle's list on screen looking current under
    // a "Load failed" status.
    followingUsers = [];
    followingHasMore = false;
    renderFollowing();
  } else {
    requestedCount += FOLLOWING_PAGE_SIZE;
  }
  followingStatusEl.textContent = "Loading…";
  try {
    const params = new URLSearchParams({ count: String(requestedCount) });
    if (followingUsername) params.set("username", followingUsername);
    const data = await fetchJson(`/tiktok/following?${params.toString()}`);
    // Only commit the grown count once the request it was for actually
    // succeeded — a failed "Load more" must not leave followingCount
    // bumped past what's actually on screen, or the next click would
    // skip straight past a size that's never been successfully loaded.
    followingCount = requestedCount;
    followingUsername = data.username;
    if (!followingUsernameInput.value.trim()) {
      followingUsernameInput.value = followingUsername;
    }
    saveFollowingHandlePreference(followingUsername);
    followingUsers = data.users || [];
    followingHasMore = Boolean(data.hasMore);
    followingLoaded = true;
    const inLibraryCount = followingUsers.filter((u) => u.inLibrary).length;
    // "Showing N of M" rather than a bare "N/M" — same phrasing pattern as
    // paginated lists elsewhere, clearer than a fraction that reads
    // ambiguously (percentage? ratio?) out of context.
    const ofTotal = typeof data.total === "number" ? ` of ${data.total}` : "";
    followingStatusEl.textContent = `@${followingUsername}: showing ${followingUsers.length}${ofTotal} followed account${followingUsers.length === 1 ? "" : "s"}, ${inLibraryCount} already in library.`;
    renderFollowing();
  } catch (err) {
    followingStatusEl.textContent = `Load failed: ${err.message}`;
  } finally {
    followingLoading = false;
    followingLoadBtn.disabled = false;
    followingMoreBtn.disabled = false;
  }
}

function renderFollowing() {
  followingListEl.innerHTML = "";
  followingEmptyState.hidden = !followingLoaded || followingUsers.length > 0;
  for (const user of followingUsers) {
    followingListEl.appendChild(renderFollowingCard(user));
  }
  followingMoreBtn.hidden = !followingHasMore;
}

function renderFollowingCard(user) {
  const card = document.createElement("div");
  card.className = "following-card";
  card.classList.toggle("in-library", Boolean(user.inLibrary));

  const badge = document.createElement("span");
  badge.className = "following-badge";
  badge.textContent = user.inLibrary ? "In library" : "New";
  card.appendChild(badge);

  const avatar = document.createElement("img");
  avatar.className = "following-avatar";
  avatar.src = user.avatar || "";
  avatar.alt = user.nickname || user.uniqueId || "";
  avatar.loading = "lazy";
  card.appendChild(avatar);

  const name = document.createElement("div");
  name.className = "following-nickname";
  name.textContent = user.nickname || user.uniqueId || "Unknown";
  card.appendChild(name);

  const handle = document.createElement("a");
  handle.className = "following-handle";
  handle.textContent = `@${user.uniqueId}`;
  handle.href = `https://www.tiktok.com/@${user.uniqueId}`;
  handle.target = "_blank";
  handle.rel = "noopener noreferrer";
  card.appendChild(handle);

  if (user.personId) {
    const personLink = document.createElement("a");
    personLink.className = "following-person-link";
    personLink.textContent = user.personName || "View person";
    personLink.href = `/person.html?id=${encodeURIComponent(user.personId)}`;
    card.appendChild(personLink);
  } else if (!user.inLibrary) {
    // Not in the library at all yet — one-click "pull them in" via the
    // same free /tiktok/download-profile flow the People tab's "Download
    // Profile" button and person.html both use, with no `limit` in the
    // request body so the route's own default set (currently 15 posts)
    // applies rather than adding a second place that number is chosen.
    const downloadBtn = document.createElement("button");
    downloadBtn.className = "following-download-btn";
    downloadBtn.type = "button";
    downloadBtn.textContent = "Download profile";
    const status = document.createElement("span");
    status.className = "following-download-status";
    downloadBtn.addEventListener("click", () =>
      downloadFollowingProfile(user.uniqueId, downloadBtn, status),
    );
    card.appendChild(downloadBtn);
    card.appendChild(status);
  }

  return card;
}

async function downloadFollowingProfile(username, button, statusEl) {
  button.disabled = true;
  statusEl.classList.remove("error", "success");
  statusEl.textContent = "Downloading…";
  let pollActive = true;
  const progressTimer = setInterval(
    () => pollDownloadProfileProgress(statusEl, null, () => pollActive),
    1000,
  );
  try {
    const result = await fetchJson("/tiktok/download-profile", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username }),
    });
    pollActive = false; // before writing the result below — see pollDownloadProfileProgress's own comment
    statusEl.classList.add("success");
    statusEl.textContent = `Downloaded ${result.downloaded}, skipped ${result.skipped}${result.failed.length ? `, ${result.failed.length} failed` : ""}.`;
    if (result.downloaded > 0) {
      pendingIndexingStatusEl = statusEl;
      await refreshMedia();
      pollWhileIndexing();
    }
  } catch (err) {
    pollActive = false;
    statusEl.classList.add("error");
    statusEl.textContent = `Download failed: ${err.message}`;
  } finally {
    // Re-enable regardless of outcome — same as startProfileDownload's own
    // finally — indexing (if any got queued above) runs on its own after
    // this, tracked only by statusEl's text via pendingIndexingStatusEl.
    clearInterval(progressTimer);
    button.disabled = false;
  }
}

searchInput.addEventListener("input", (e) => {
  searchTerm = e.target.value;
  saveBrowseState();
  clearTimeout(searchDebounce);
  searchDebounce = setTimeout(() => refreshPersons(true), 300);
});
hideSinglesCheckbox.addEventListener("change", () => { saveBrowseState(); refreshPersons(true); });
favoritesOnlyCheckbox.addEventListener("change", () => { saveBrowseState(); refreshPersons(true); });
personsSortSelect.addEventListener("change", () => { saveBrowseState(); refreshPersons(true); });
personsLoadMoreBtn.addEventListener("click", () => refreshPersons(false));

// Infinite scroll for the persons grid — same approach as the media
// grid's mediaLoadMoreObserver below (button doubles as sentinel).
const personsLoadMoreObserver = new IntersectionObserver(
  (entries) => {
    if (
      entries[0].isIntersecting &&
      !personsLoadMoreBtn.hidden &&
      !personsLoadMoreBtn.disabled
    ) {
      refreshPersons(false);
    }
  },
  { rootMargin: "400px" },
);
personsLoadMoreObserver.observe(personsLoadMoreBtn);
mediaLoadMoreBtn.addEventListener("click", () => refreshMedia(false));

// Infinite scroll for the media grid: the "Load more" button doubles as
// the scroll sentinel — it stays in the DOM across renderMedia() calls
// (only its hidden/disabled state changes), so observing it directly
// avoids needing a separate placeholder element. rootMargin fires the
// fetch a bit before it's actually on-screen so new cards are ready by
// the time the user scrolls to them.
const mediaLoadMoreObserver = new IntersectionObserver(
  (entries) => {
    if (
      entries[0].isIntersecting &&
      !mediaLoadMoreBtn.hidden &&
      !mediaLoadMoreBtn.disabled
    ) {
      refreshMedia(false);
    }
  },
  { rootMargin: "400px" },
);
mediaLoadMoreObserver.observe(mediaLoadMoreBtn);

photoSearchInput.addEventListener("input", (e) => {
  photoSearchTerm = e.target.value;
  saveBrowseState();
  clearTimeout(photoSearchDebounce);
  photoSearchDebounce = setTimeout(() => {
    refreshMedia(true);
  }, 300);
});

// The Photos tab's own favorites toggle used to switch mediaGrid between
// mediaFiles and favoriteMediaFiles in place, with its own copy of the
// filtering/rendering — kept drifting out of sync with the dedicated
// Favorites tab (refreshFavMedia/renderFavMedia) added alongside it, and
// its card renderer always indexed into mediaFiles even while showing
// favorites, breaking the lightbox's prev/next. Just route to the tab.
favPill.addEventListener("click", () => switchTab("favorites"));

favSortSelect.addEventListener("change", () => {
  favSort = favSortSelect.value;
  saveBrowseState();
  renderFavMedia();
});
favPersonFilterSelect.addEventListener("change", () => {
  favPersonFilter = favPersonFilterSelect.value || null;
  saveBrowseState();
  renderFavMedia();
});
favSourceFilterSelect.addEventListener("change", () => {
  favSourceFilter = favSourceFilterSelect.value || null;
  saveBrowseState();
  renderFavMedia();
});
favDateFilterSelect.addEventListener("change", () => {
  favDateFilter = favDateFilterSelect.value || null;
  saveBrowseState();
  renderFavMedia();
});
mediaSortSelect.addEventListener("change", () => {
  mediaSort = mediaSortSelect.value;
  saveBrowseState();
  refreshMedia(true);
});
mediaDensitySelect.addEventListener("change", () => {
  mediaDensity = mediaDensitySelect.value;
  mediaGrid.dataset.density = mediaDensity;
  mediaRowHeights = [];
  mediaRowKeys = [];
  saveBrowseState();
  renderMedia();
});

mediaSelectToggle.addEventListener("click", () =>
  setMediaSelectMode(!mediaSelectMode),
);
mediaBulkFavoriteBtn.addEventListener("click", bulkFavoriteSelectedMedia);
mediaBulkDeleteBtn.addEventListener("click", bulkDeleteSelectedMedia);
dupScanBtn.addEventListener("click", scanDuplicates);
dupBulkDeleteBtn.addEventListener("click", bulkDeleteSelectedDuplicates);
followingLoadBtn.addEventListener("click", () => loadFollowing(true));
followingMoreBtn.addEventListener("click", () => loadFollowing(false));

scanBtn.addEventListener("click", startScan);
addMediaBtn.addEventListener("click", openAddMediaDialog);
addMediaCloseBtn.addEventListener("click", closeAddMediaDialog);
addMediaDialog.addEventListener("click", (e) => {
  if (e.target === addMediaDialog) closeAddMediaDialog();
});
addMediaDialog.addEventListener("keydown", trapAddMediaDialogFocus);
downloadBtn.addEventListener("click", startDownload);
downloadUrlInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") startDownload();
});
downloadProfileBtn.addEventListener("click", startProfileDownload);
downloadHistoryToggle.addEventListener("click", toggleDownloadHistory);
reviewRefreshBtn.addEventListener("click", loadDuplicateSuggestions);
downloadProfileUsernameInput.addEventListener("keydown", (e) => {
  // A disabled button ignores clicks natively, but Enter here calls
  // startProfileDownload() directly — without this check, mashing Enter
  // mid-request would fire overlapping requests, bypassing the button's
  // own in-progress guard.
  if (e.key === "Enter" && !downloadProfileBtn.disabled) startProfileDownload();
});

// ── Sidebar toggle ── (shared with person.html — see common.js)
wireSidebarToggle();

// ── Tab switching ──
const sidebarItems = document.querySelectorAll(".sidebar-item");
const tabContents = document.querySelectorAll(".tab-content");

function nextTabRenderBoundary() {
  return new Promise((resolve) => {
    if (typeof window.requestAnimationFrame === "function") {
      window.requestAnimationFrame(() => resolve());
    } else {
      resolve();
    }
  });
}

function switchTab(tab) {
  activeTab = tab;
  saveBrowseState();
  sidebarItems.forEach((item) => {
    const isActive = item.dataset.tab === tab;
    item.classList.toggle("active", isActive);
    // aria-current="page" is the current-page semantic screen readers
    // expect from a nav — .active alone is purely visual. Set (not just
    // toggled off) since a plain removeAttribute on the inactive ones
    // would leave the attribute present-but-false, which some assistive
    // tech still announces as "current."
    if (isActive) item.setAttribute("aria-current", "page");
    else item.removeAttribute("aria-current");
  });
  tabContents.forEach((content) => {
    content.classList.toggle("active", content.id === `tab-${tab}`);
  });
  if (tab !== "photos") updateMediaDateIndicator(); // hides it immediately

  let loader = Promise.resolve();
  if (tab === "people") {
    loader = Promise.all([refreshPersons(true), loadDuplicateSuggestions()]);
  } else if (tab === "review") {
    loader = loadDuplicateSuggestions();
  } else if (tab === "photos") {
    loader = refreshMedia(true);
  } else if (tab === "favorites") {
    loader = refreshFavMedia(true);
  } else if (tab === "albums") {
    loader = loadAlbums();
  } else if (tab === "duplicates") {
    loader = loadDuplicateScanStatus();
  } else if (tab === "following") {
    if (!followingLoaded) loader = loadFollowing(true);
  } else if (tab === "overview") {
    loader = startOverview();
  }
  if (tab !== "overview" && overviewIsPlaying) stopOverview();
  return Promise.resolve(loader).then(nextTabRenderBoundary);
}

sidebarItems.forEach((item) => {
  item.addEventListener("click", () => {
    switchTab(item.dataset.tab);
    // On mobile the sidebar is a drawer, not an in-flow column — without
    // this, picking a tab from it would leave the drawer covering the
    // newly-selected tab's content instead of showing it. A no-op on
    // desktop/when the drawer isn't open.
    closeMobileSidebarDrawer();
  });
});

// ── Keyboard shortcuts ──
// "/" focuses the *current* tab's own search box — same GitHub/Slack-style
// convention, guarded (isTypingTarget, common.js) against hijacking a
// literal "/" typed into a real text field. Previously always jumped to
// the People tab's search regardless of which tab was open, ignoring the
// other two search boxes entirely. Favorites/Duplicates/Following/
// Overview have no search box of their own — "/" is a no-op there rather
// than jumping somewhere the user didn't ask for.
const TAB_SEARCH_INPUTS = {
  people: searchInput,
  photos: photoSearchInput,
  albums: albumSearchInput,
};

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !addMediaDialog.hidden) {
    e.preventDefault();
    closeAddMediaDialog();
    return;
  }
  if (e.key !== "/" || isTypingTarget(document.activeElement)) return;
  const input = TAB_SEARCH_INPUTS[activeTab];
  if (!input) return;
  e.preventDefault();
  input.focus();
});

// ── Albums ──
// Every downloaded file is named tiktok-<timestamp>-<hex>.{mp4,jpg} (see
// lib/tiktokDownload.js) — grouping by first-letter-of-filename (the old
// behavior here) dumped virtually the whole library into one "T" bucket.
// Hashtags are the one piece of real per-file metadata already aggregated
// server-side with counts (GET /api/media/tags, the same endpoint the
// Library tab's own tag filter bar uses) and give an album real meaning:
// people/topics that actually recur across the library.
let albumSearchDebounce = null;

async function loadAlbums() {
  const term = albumSearchInput.value.trim().toLowerCase();
  albumsGrid.innerHTML = "";
  albumsEmptyState.hidden = true;
  let tags = [];
  try {
    const data = await fetchJson("/api/media/tags");
    tags = data.tags || [];
  } catch (err) {
    albumsEmptyState.hidden = false;
    albumsEmptyState.textContent = `Could not load albums: ${err.message}`;
    return;
  }
  if (term) tags = tags.filter((t) => t.tag.toLowerCase().includes(term));
  if (!tags.length) {
    albumsEmptyState.hidden = false;
    albumsEmptyState.textContent = "No albums to display yet.";
    return;
  }
  for (const { tag, count } of tags) {
    const card = document.createElement("div");
    card.className = "album-card";
    card.title = tag; // full text on hover — .album-card h3 truncates long tags
    card.innerHTML = `<h3>${tag}</h3><p>${count} item${count === 1 ? "" : "s"}</p>`;
    // Same two-call sequence command-palette.js's tag-jump already uses —
    // setTagFilterTo() (unlike setTagFilter()) always ends up filtered by
    // this tag rather than toggling it off if already active, and clears
    // any leftover search/prefix filter first.
    card.addEventListener("click", () => {
      switchTab("photos");
      setTagFilterTo(tag);
    });
    albumsGrid.appendChild(card);
  }
}

albumSearchInput.addEventListener("input", () => {
  clearTimeout(albumSearchDebounce);
  albumSearchDebounce = setTimeout(loadAlbums, 300);
});

// ── Overview — rolling media player (public/index.html #tab-overview) ──
// See plans/overview-media-player.md for the design this follows.

function loadOverviewMutePreference() {
  try {
    const stored = localStorage.getItem(OVERVIEW_STORAGE_KEY);
    // Absent key (first visit) also starts muted — see plan §4.3, browser
    // autoplay policy requires it.
    overviewIsMuted = stored === null ? true : stored === "true";
  } catch {
    overviewIsMuted = true;
  }
}

function saveOverviewMutePreference() {
  try {
    localStorage.setItem(OVERVIEW_STORAGE_KEY, String(overviewIsMuted));
  } catch {
    // ignore — preference just won't persist across reloads
  }
}

function loadOverviewShufflePreference() {
  try {
    overviewIsShuffled = localStorage.getItem(OVERVIEW_SHUFFLE_STORAGE_KEY) === "true";
  } catch {
    overviewIsShuffled = false;
  }
}

function saveOverviewShufflePreference() {
  try {
    localStorage.setItem(OVERVIEW_SHUFFLE_STORAGE_KEY, String(overviewIsShuffled));
  } catch {
    // ignore — preference just won't persist across reloads
  }
}

function loadOverviewIntervalPreference() {
  try {
    const stored = Number(localStorage.getItem(OVERVIEW_INTERVAL_STORAGE_KEY));
    // Only trust a value that's actually one of the known options — a
    // hand-edited or stale localStorage value could hold anything, and a
    // bogus per-image duration would silently break the slideshow's own
    // advance timer.
    overviewImageDuration = OVERVIEW_INTERVAL_OPTIONS_MS.includes(stored)
      ? stored
      : OVERVIEW_DEFAULT_IMAGE_DURATION;
  } catch {
    overviewImageDuration = OVERVIEW_DEFAULT_IMAGE_DURATION;
  }
  overviewIntervalSelect.value = String(overviewImageDuration);
}

function saveOverviewIntervalPreference() {
  try {
    localStorage.setItem(OVERVIEW_INTERVAL_STORAGE_KEY, String(overviewImageDuration));
  } catch {
    // ignore — preference just won't persist across reloads
  }
}

// Fisher-Yates — used to build overviewMediaList's play order from
// overviewBaseList when shuffle is on, so every file plays exactly once per
// lap (no naive "pick random next" repeats/skips) while still supporting a
// meaningful prev/next since it's a fixed permutation, not re-randomized
// per step.
function shuffleArray(arr) {
  const out = arr.slice();
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

function updateOverviewShuffleBtn() {
  overviewShuffleBtn.setAttribute("aria-pressed", String(overviewIsShuffled));
  overviewShuffleBtn.classList.toggle("active", overviewIsShuffled);
}

function toggleOverviewShuffle() {
  overviewIsShuffled = !overviewIsShuffled;
  updateOverviewShuffleBtn();
  saveOverviewShufflePreference();
  if (!overviewBaseList.length) return;
  // Keep showing the file already on screen rather than jumping — just
  // re-point overviewCurrentIndex at its new position in the reordered
  // list, don't re-render (the media itself hasn't changed, so restarting
  // playback here would be pure disruption).
  const currentFile = overviewMediaList[overviewCurrentIndex];
  overviewMediaList = overviewIsShuffled
    ? shuffleArray(overviewBaseList)
    : overviewBaseList.slice();
  const newIndex = overviewMediaList.indexOf(currentFile);
  overviewCurrentIndex = newIndex >= 0 ? newIndex : 0;
  overviewCounter.textContent = `${overviewCurrentIndex + 1} / ${overviewMediaList.length}`;
}

// Fetches every page of /media-list against the unfiltered list — Overview
// plays the whole library, not a search/tag/prefix subset.
async function loadOverviewMedia() {
  const files = [];
  let offset = 0;
  for (;;) {
    const data = await fetchJson(
      `/api/media/media-list?limit=${OVERVIEW_MEDIA_PAGE_SIZE}&offset=${offset}`,
    );
    files.push(...(data.files || []));
    offset += (data.files || []).length;
    const total = typeof data.total === "number" ? data.total : files.length;
    if (!data.files || !data.files.length || offset >= total) break;
  }
  overviewAllMedia = files;
  renderOverviewPersonFilterOptions();
  applyOverviewFilters(false);
}

function overviewPersonLabel(file) {
  return file.author?.handle || file.author?.name || "Unknown";
}

function renderOverviewPersonFilterOptions() {
  const labels = Array.from(new Set(overviewAllMedia.map(overviewPersonLabel))).sort(
    (a, b) => a.localeCompare(b),
  );
  overviewPersonFilterSelect.innerHTML = "";
  const allOpt = document.createElement("option");
  allOpt.value = "";
  allOpt.textContent = "All people";
  overviewPersonFilterSelect.appendChild(allOpt);
  for (const label of labels) {
    const opt = document.createElement("option");
    opt.value = label;
    opt.textContent = label;
    overviewPersonFilterSelect.appendChild(opt);
  }
  overviewPersonFilterSelect.value = labels.includes(overviewPersonFilter)
    ? overviewPersonFilter
    : "";
  overviewPersonFilter = overviewPersonFilterSelect.value || null;
}

function applyOverviewFilters(renderCurrent = true) {
  const currentUrl = overviewMediaList[overviewCurrentIndex]?.url;
  overviewBaseList = overviewAllMedia.filter((file) => {
    if (overviewPersonFilter && overviewPersonLabel(file) !== overviewPersonFilter) return false;
    if (overviewTypeFilter && file.type !== overviewTypeFilter) return false;
    return !overviewFavoritesOnly || favoriteUrls.has(file.url);
  });
  overviewMediaList = overviewIsShuffled
    ? shuffleArray(overviewBaseList)
    : overviewBaseList.slice();
  const retained = overviewMediaList.findIndex((file) => file.url === currentUrl);
  overviewCurrentIndex = retained >= 0 ? retained : 0;
  overviewEmptyState.hidden = overviewMediaList.length > 0;
  overviewEmptyState.textContent = overviewAllMedia.length
    ? "No media matches the selected Overview filters."
    : "No media to play yet — download something or drop files into ROLLCALL_MEDIA_DIR.";
  if (!overviewMediaList.length) {
    clearOverviewTimer();
    overviewVideo.pause();
    overviewVideo.hidden = true;
    overviewImage.hidden = true;
    overviewCaption.hidden = true;
    overviewCounter.textContent = "0 / 0";
  } else if (renderCurrent && activeTab === "overview" && overviewIsPlaying) {
    renderOverviewItem();
  }
}

function updateOverviewFilters() {
  overviewPersonFilter = overviewPersonFilterSelect.value || null;
  overviewTypeFilter = overviewTypeFilterSelect.value || null;
  overviewFavoritesOnly = overviewFavoritesFilterCheckbox.checked;
  saveBrowseState();
  applyOverviewFilters();
}

function getItemDuration(file) {
  if (file.type === "video") {
    // onended (renderOverviewItem) drives normal advancement for a video —
    // this timer is only the cap / stall watchdog, so it must never arm
    // earlier than the cap or it races onended at the end of every short
    // video.
    return OVERVIEW_MAX_VIDEO_DURATION;
  }
  return overviewImageDuration;
}

function updateOverviewMuteBtn() {
  overviewMuteBtn.textContent = overviewIsMuted ? "\u{1F507}" : "\u{1F50A}";
  overviewMuteBtn.setAttribute("aria-pressed", String(overviewIsMuted));
  overviewMuteBtn.setAttribute("aria-label", overviewIsMuted ? "Unmute" : "Mute");
  overviewMuteBtn.title = overviewIsMuted ? "Unmute" : "Mute";
  overviewVideo.muted = overviewIsMuted;
}

function updateOverviewPlayBtn() {
  const playing = overviewIsPlaying && !overviewIsPaused;
  overviewPlayBtn.textContent = playing ? "❚❚" : "▶";
  overviewPlayBtn.setAttribute("aria-pressed", String(playing));
  overviewPlayBtn.setAttribute("aria-label", playing ? "Pause slideshow" : "Play slideshow");
  overviewPlayBtn.title = playing ? "Pause slideshow" : "Play slideshow";
}

function toggleOverviewMute() {
  overviewIsMuted = !overviewIsMuted;
  updateOverviewMuteBtn();
  saveOverviewMutePreference();
}

// Fullscreens the whole player (controls included), not just the media
// container — same choice lightbox.js makes for its own dialog, so the
// slideshow stays pausable/skippable while fullscreen instead of only
// showing bare media with no way to react to it. Driven by the browser's
// own fullscreenchange event (wired below), not just this button's click,
// so the state can't drift when the user exits via Escape/F11 instead.
function toggleOverviewFullscreen() {
  if (document.fullscreenElement === overviewPlayerEl) {
    document.exitFullscreen().catch(() => {});
  } else if (overviewPlayerEl.requestFullscreen) {
    overviewPlayerEl.requestFullscreen().catch(() => {});
  }
}

document.addEventListener("fullscreenchange", () => {
  const isFull = document.fullscreenElement === overviewPlayerEl;
  overviewFullscreenBtn.setAttribute("aria-pressed", String(isFull));
  overviewFullscreenBtn.setAttribute("aria-label", isFull ? "Exit fullscreen" : "Fullscreen");
  overviewFullscreenBtn.title = isFull ? "Exit fullscreen" : "Fullscreen";
});

function updateOverviewIntervalFromSelect() {
  const ms = Number(overviewIntervalSelect.value);
  if (!OVERVIEW_INTERVAL_OPTIONS_MS.includes(ms)) return;
  overviewImageDuration = ms;
  saveOverviewIntervalPreference();
  // Only the *next* scheduled advance uses the new interval — rescheduling
  // an already-running timer would restart the current item's countdown
  // from zero, which reads as a stutter rather than a preference change.
}

// Clears whatever's scheduling the next advance — always called before
// arming a new timer or leaving the player, so pause/resume/prev/next can't
// stack timers against each other.
function clearOverviewTimer() {
  if (overviewDisplayTimer) {
    clearTimeout(overviewDisplayTimer);
    overviewDisplayTimer = null;
  }
}

// Author link (jump to that person's page)/stats/caption/hashtags/date —
// same renderMediaCardMeta() the Library grid and lightbox already use, no
// tag-click filtering here (Overview has no tag filter of its own to wire
// it into). Hidden entirely rather than left as an empty box for files
// with no captured metadata.
function renderOverviewCaption(file) {
  overviewCaption.innerHTML = "";
  const frag = renderMediaCardMeta(file, null);
  overviewCaption.hidden = !frag.children.length;
  overviewCaption.appendChild(frag);
}

function renderOverviewItem() {
  clearOverviewTimer(); // every entry path re-arms below; overviewPrev doesn't clear on its own
  const file = overviewMediaList[overviewCurrentIndex];
  overviewCounter.textContent = `${overviewCurrentIndex + 1} / ${overviewMediaList.length}`;
  if (!file) return;
  renderOverviewCaption(file);

  if (file.type === "video") {
    overviewImage.hidden = true;
    overviewVideo.hidden = false;
    overviewVideo.src = file.url;
    overviewVideo.muted = overviewIsMuted;
    overviewVideo.currentTime = 0;
    overviewVideo.onended = handleOverviewVideoEnd;
    overviewVideo.onloadedmetadata = () => scheduleOverviewAdvance();
    overviewVideo.play().catch(() => {
      // Autoplay rejected (e.g. browser policy despite muted) — the display
      // timer below still advances the player past this item.
    });
  } else {
    overviewVideo.hidden = true;
    overviewVideo.pause();
    overviewVideo.removeAttribute("src");
    overviewImage.hidden = false;
    overviewImage.alt = decodeURIComponent(file.url.split("/").pop() || file.url);
    overviewImage.src = gridThumbUrl(file.url);
    scheduleOverviewAdvance();
  }
}

function scheduleOverviewAdvance() {
  clearOverviewTimer();
  const file = overviewMediaList[overviewCurrentIndex];
  const duration = getItemDuration(file);
  overviewDisplayTimer = setTimeout(advanceOverview, duration);
}

function handleOverviewVideoEnd() {
  advanceOverview();
}

function advanceOverview() {
  clearOverviewTimer();
  if (!overviewMediaList.length) return;
  overviewCurrentIndex = (overviewCurrentIndex + 1) % overviewMediaList.length;
  renderOverviewItem();
}

function overviewPrev() {
  if (!overviewMediaList.length) return;
  overviewCurrentIndex =
    (overviewCurrentIndex - 1 + overviewMediaList.length) % overviewMediaList.length;
  renderOverviewItem();
}

function overviewNext() {
  advanceOverview();
}

function toggleOverviewPlayPause() {
  if (overviewIsPaused) resumeOverview();
  else pauseOverview();
}

async function startOverview() {
  loadOverviewMutePreference();
  updateOverviewMuteBtn();
  loadOverviewShufflePreference();
  updateOverviewShuffleBtn();
  loadOverviewIntervalPreference();
  updateOverviewPlayBtn();
  if (!overviewAllMedia.length) {
    try {
      await loadOverviewMedia();
    } catch (err) {
      overviewEmptyState.hidden = false;
      overviewEmptyState.textContent = `Could not load media: ${err.message}`;
      overviewCounter.textContent = "0 / 0";
      return;
    }
  }
  overviewEmptyState.hidden = overviewMediaList.length > 0;
  if (!overviewMediaList.length) {
    overviewCounter.textContent = "0 / 0";
    return;
  }
  // The user may have switched tabs while the library loaded — switchTab's
  // stopOverview() only fires once overviewIsPlaying is already true, so it
  // ran (if at all) before this function ever set it. Check directly.
  if (activeTab !== "overview") return;
  overviewIsPlaying = true;
  overviewIsPaused = false;
  updateOverviewPlayBtn();
  renderOverviewItem();
}

function stopOverview() {
  overviewIsPlaying = false;
  overviewIsPaused = false;
  updateOverviewPlayBtn();
  clearOverviewTimer();
  overviewVideo.pause();
  overviewVideo.hidden = true;
  overviewImage.hidden = true;
  overviewCaption.hidden = true;
}

// Visibility loss (not a tab switch) pauses in place — video pauses,
// display timer clears — rather than stopping outright, so resumeOverview()
// can pick back up at the same item. See plan §4.5/§4.6.
function pauseOverview() {
  if (!overviewIsPlaying || overviewIsPaused) return;
  overviewIsPaused = true;
  updateOverviewPlayBtn();
  clearOverviewTimer();
  if (!overviewVideo.hidden) overviewVideo.pause();
}

function resumeOverview() {
  if (!overviewIsPlaying || !overviewIsPaused) return;
  overviewIsPaused = false;
  updateOverviewPlayBtn();
  if (!overviewVideo.hidden) {
    overviewVideo.play().catch(() => {});
  }
  scheduleOverviewAdvance();
}

document.addEventListener("visibilitychange", () => {
  if (activeTab !== "overview") return;
  if (document.hidden) {
    pauseOverview();
  } else {
    resumeOverview();
  }
});

overviewMuteBtn.addEventListener("click", toggleOverviewMute);
overviewShuffleBtn.addEventListener("click", toggleOverviewShuffle);
overviewPlayBtn.addEventListener("click", toggleOverviewPlayPause);
overviewFullscreenBtn.addEventListener("click", toggleOverviewFullscreen);
overviewIntervalSelect.addEventListener("change", updateOverviewIntervalFromSelect);
overviewPrevBtn.addEventListener("click", overviewPrev);
overviewNextBtn.addEventListener("click", overviewNext);
overviewPersonFilterSelect.addEventListener("change", updateOverviewFilters);
overviewTypeFilterSelect.addEventListener("change", updateOverviewFilters);
overviewFavoritesFilterCheckbox.addEventListener("change", updateOverviewFilters);

// Same letter-key aliases the lightbox already uses (ArrowLeft/p,
// ArrowRight/n, Space/k) — scoped to the Overview tab only, guarded against
// hijacking a literal keypress in a real text field the same way the "/"
// handler above is.
const OVERVIEW_CONTROL_BTNS = [
  overviewPrevBtn,
  overviewNextBtn,
  overviewMuteBtn,
  overviewShuffleBtn,
  overviewPlayBtn,
  overviewFullscreenBtn,
];
document.addEventListener("keydown", (e) => {
  if (activeTab !== "overview" || isTypingTarget(document.activeElement)) return;
  // Same reasoning as lightbox.js's onModalButton check: a focused button's
  // own native Space-activates-click behavior fires *before* this listener
  // (bubble phase), so without this, Space while focus is sitting on e.g.
  // the just-clicked Shuffle button would both re-trigger that button's own
  // click *and* toggle play/pause here. Only Space (not the letter aliases,
  // which have no native per-button activation semantics) needs the guard.
  if (e.key === " " && OVERVIEW_CONTROL_BTNS.includes(document.activeElement)) return;
  if (e.key === "ArrowLeft" || e.key === "p") {
    overviewPrev();
  } else if (e.key === "ArrowRight" || e.key === "n") {
    overviewNext();
  } else if (e.key === " " || e.key === "k") {
    e.preventDefault(); // Space would otherwise also activate a focused button
    toggleOverviewPlayPause();
  } else if (e.key === "m") {
    toggleOverviewMute();
  } else if (e.key === "s") {
    toggleOverviewShuffle();
  }
});

// ── Init ──
(async function init() {
  const params = new URLSearchParams(window.location.search);
  const browseState = restoreBrowseState();
  const revealUrl = params.get("reveal");
  if (revealUrl) {
    photoSearchTerm = decodeURIComponent(revealUrl.split("/").pop() || revealUrl);
    photoSearchInput.value = photoSearchTerm;
    mediaTagFilter = null;
    mediaCoverageFilter = null;
  }
  resyncStoredToken();
  await refreshStatus();
  await refreshCoverage();
  await refreshStorageStats();
  await loadFavorites();
  await refreshPersons();
  loadDuplicateSuggestions();
  await refreshMedia();

  // ?tab= lets another page's sidebar link straight into a tab here (e.g.
  // person.html's "Library" link) — People stays the default with no param.
  const requestedTab = params.get("tab") || browseState.activeTab;
  if (["people", "review", "photos", "albums", "favorites", "duplicates", "following", "overview"].includes(requestedTab)) {
    await switchTab(requestedTab);
  }

  // ?tag= is the Photos-tab equivalent — lets the command palette (see
  // command-palette.js) link straight into a filtered tag from any page
  // without duplicating its filter-switching logic client-side. Only
  // meaningful alongside ?tab=photos; harmless no-op otherwise since
  // setTagFilter's refresh only affects mediaTagFilter/mediaFiles.
  const requestedTag = params.get("tag");
  if (requestedTag && activeTab === "photos") {
    setTagFilter(requestedTag);
  }

  // ?focus=search — the "/" shortcut's landing point when triggered from
  // person.html (which has no local search input of its own, see
  // person.js). requestedTab above already defaults People into view
  // (its "if" only switches away from it), so this just needs to focus.
  if (params.get("focus") === "search") {
    searchInput.focus();
  }

  if ((params.get("restore") === "1" || !params.has("tab")) && Number.isFinite(browseState.scrollY)) {
    window.scrollTo?.(0, browseState.scrollY);
  }
})();
