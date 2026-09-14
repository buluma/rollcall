'use strict';
/* global readBrowseContext, writeBrowseContext, renderGridSkeleton */
/* global loadOverviewMutePreference, saveOverviewMutePreference */
/* global loadOverviewShufflePreference, saveOverviewShufflePreference */
/* global loadOverviewIntervalPreference, saveOverviewIntervalPreference */
/* global loadAlbums */
/* global shuffleArray */
/* global refreshFavMedia */
/* global loadDuplicateScanStatus */
/* global loadFollowingIfNeeded */
/* global refreshMedia, setTagFilter, updateMediaDateIndicator */
/* exported dupScanBtn, dupScanStatusEl, dupBulkDeleteBtn */
/* exported dupGroupsEl, dupEmptyState, dupBulkBarEl, dupBulkCountEl */
/* exported mediaEmptyState, mediaTagListEl, mediaTagFilterEl */
/* exported mediaCoverageFilterEl, mediaDateIndicatorEl, mediaLoadMoreBtn */
/* exported mediaSelectToggle, mediaBulkBarEl, mediaBulkCountEl */
/* exported lightboxFavoriteOptions, deleteMediaFile */
/* exported photoSearchTerm, mediaSort, mediaDensity */
/* exported mediaTagFilter, mediaCoverageFilter */
/* exported followingUsernameInput, followingLoadBtn, followingStatusEl */
/* exported followingListEl, followingMoreBtn, followingEmptyState */
/* exported favPill, favMediaGrid, favEmptyState, favPersonFilterSelect */
/* exported favSourceFilterSelect, favTypeFilterEl */
/* exported favoriteMediaFiles, favVisibleFiles, favMediaRequestId */
/* exported albumsGrid, albumsEmptyState */
/* exported overviewFullscreenBtn, overviewNextBtn, overviewPrevBtn */
/* exported toggleOverviewFullscreen, toggleOverviewMute, toggleOverviewPlayPause */
/* exported toggleOverviewShuffle, updateOverviewFilters, updateOverviewIntervalFromSelect */
/* exported overviewNext, overviewPrev */
/* exported searchTerm, searchDebounce */
/* exported mediaBulkFavoriteBtn, mediaBulkDeleteBtn */
/* exported startScan, openAddMediaDialog, closeAddMediaDialog, trapAddMediaDialogFocus */
/* exported startDownload, startProfileDownload, toggleDownloadHistory */
/* exported addMediaBtn, addMediaCloseBtn, downloadHistoryToggle */
/* exported reviewRefreshBtn */
/* exported albumSearchInput */

const statusBar = document.getElementById('status-bar');
const systemStatusDetails = document.getElementById('system-status-details');
const systemStatusText = document.getElementById('system-status-text');
const coverageEl = document.getElementById('coverage');
const grid = document.getElementById('persons-grid');
const emptyState = document.getElementById('empty-state');
const searchInput = document.getElementById('search');
const hideSinglesCheckbox = document.getElementById('hide-singles');
const favoritesOnlyCheckbox = document.getElementById('favorites-only');
const personsSortSelect = document.getElementById('persons-sort');
const addMediaBtn = document.getElementById('add-media-btn');
const addMediaDialog = document.getElementById('add-media-dialog');
const addMediaCloseBtn = document.getElementById('add-media-close-btn');
const scanBtn = document.getElementById('scan-btn');
const downloadUrlInput = document.getElementById('download-url');
const downloadQualitySelect = document.getElementById('download-quality');
const downloadBtn = document.getElementById('download-btn');
const downloadStatus = document.getElementById('download-status');
const downloadProfileUsernameInput = document.getElementById('download-profile-username');
const downloadProfileBtn = document.getElementById('download-profile-btn');
const downloadProfileStatus = document.getElementById('download-profile-status');
const downloadProfileProgress = document.getElementById('download-profile-progress');
const downloadHistoryToggle = document.getElementById('download-history-toggle');
const downloadHistoryList = document.getElementById('download-history-list');
const duplicateSuggestionsSection = document.getElementById('duplicate-suggestions');
const duplicateSuggestionsList = document.getElementById('duplicate-suggestions-list');
const reviewEmptyState = document.getElementById('review-empty-state');
const reviewRefreshBtn = document.getElementById('review-refresh-btn');
const reviewCount = document.getElementById('review-count');
const mediaGrid = document.getElementById('media-grid');
const mediaEmptyState = document.getElementById('media-empty-state');
const mediaTagListEl = document.getElementById('media-tag-list');
const mediaTagFilterEl = document.getElementById('media-tag-filter');
const mediaCoverageFilterEl = document.getElementById('media-coverage-filter');
const mediaDateIndicatorEl = document.getElementById('media-date-indicator');
const personsLoadMoreBtn = document.getElementById('persons-load-more');
const mediaLoadMoreBtn = document.getElementById('media-load-more');
const photoSearchInput = document.getElementById('photo-search');
const mediaSortSelect = document.getElementById('media-sort');
const mediaDensitySelect = document.getElementById('media-density');
const favPill = document.getElementById('fav-pill');
const favMediaGrid = document.getElementById('fav-media-grid');
const favEmptyState = document.getElementById('fav-empty-state');
const favSortSelect = document.getElementById('fav-sort');
const favPersonFilterSelect = document.getElementById('fav-person-filter');
const favSourceFilterSelect = document.getElementById('fav-source-filter');
const favDateFilterSelect = document.getElementById('fav-date-filter');
const favTypeFilterEl = document.getElementById('fav-type-filter');
const albumsGrid = document.getElementById('albums-grid');
const albumsEmptyState = document.getElementById('albums-empty-state');
const albumSearchInput = document.getElementById('album-search');
const mediaSelectToggle = document.getElementById('media-select-toggle');
const mediaBulkBarEl = document.getElementById('media-bulk-bar');
const mediaBulkCountEl = document.getElementById('media-bulk-count');
const mediaBulkFavoriteBtn = document.getElementById('media-bulk-favorite');
const mediaBulkDeleteBtn = document.getElementById('media-bulk-delete');
const dupScanBtn = document.getElementById('dup-scan-btn');
const dupScanStatusEl = document.getElementById('dup-scan-status');
const dupGroupsEl = document.getElementById('dup-groups');
const dupEmptyState = document.getElementById('dup-empty-state');
const dupBulkBarEl = document.getElementById('dup-bulk-bar');
const dupBulkCountEl = document.getElementById('dup-bulk-count');
const dupBulkDeleteBtn = document.getElementById('dup-bulk-delete');
const followingUsernameInput = document.getElementById('following-username');
const followingLoadBtn = document.getElementById('following-load-btn');
const followingStatusEl = document.getElementById('following-status');
const followingListEl = document.getElementById('following-list');
const followingMoreBtn = document.getElementById('following-more-btn');
const followingEmptyState = document.getElementById('following-empty-state');
const overviewVideo = document.getElementById('overview-video');
const overviewImage = document.getElementById('overview-image');
const overviewCaption = document.getElementById('overview-caption');
const overviewMuteBtn = document.getElementById('overview-mute-btn');
const overviewShuffleBtn = document.getElementById('overview-shuffle-btn');
const overviewPlayBtn = document.getElementById('overview-play-btn');
const overviewFullscreenBtn = document.getElementById('overview-fullscreen-btn');
const overviewIntervalSelect = document.getElementById('overview-interval');
const overviewPlayerEl = document.getElementById('overview-player');
const overviewCounter = document.getElementById('overview-counter');
const overviewPrevBtn = document.getElementById('overview-prev');
const overviewNextBtn = document.getElementById('overview-next');
const overviewEmptyState = document.getElementById('overview-empty-state');
const overviewPersonFilterSelect = document.getElementById('overview-person-filter');
const overviewTypeFilterSelect = document.getElementById('overview-type-filter');
const overviewFavoritesFilterCheckbox = document.getElementById('overview-favorites-filter');
const PAGE_SIZE = 60;
const OVERVIEW_DEFAULT_IMAGE_DURATION = 5000;
const OVERVIEW_MAX_VIDEO_DURATION = 15000;
const OVERVIEW_INTERVAL_OPTIONS_MS = [3000, 5000, 8000, 12000];
const OVERVIEW_MEDIA_PAGE_SIZE = 200;

let persons = [];
let personsOffset = 0;
let personsTotal = 0;
let allPersonNames = [];
let searchTerm = '';
let searchDebounce = null;
let favoriteUrls = new Set();
// photoSearchTerm/mediaSort/mediaDensity/mediaTagFilter/mediaCoverageFilter
// stay declared here rather than in photos-tab.js (which owns the rest of
// the Photos/Library tab's state and rendering) because restoreBrowseState()
// below writes to them synchronously during init()'s pre-first-await
// section — at that point in a real page load, index.html has only run
// this script tag so far, not photos-tab.js's (script tags execute in
// document order), so a declaration living there wouldn't exist yet.
let photoSearchTerm = '';
let mediaSort = 'date-desc';
let mediaDensity = 'standard';
let mediaTagFilter = null;
let mediaCoverageFilter = null; // null | "faces" | "no-faces" | "unscanned" — see photos-tab.js's renderMediaCoverageFilterBar
let favoriteMediaFiles = [];
let favSort = 'date-desc'; // "date-desc" | "date-asc" | "person"
let favTypeFilter = null; // null | "image" | "video"
let favPersonFilter = null; // null | the exact label renderFavPersonLabel() produced
let favSourceFilter = null;
let favDateFilter = null;
let favVisibleFiles = []; // favoriteMediaFiles after favSort/favTypeFilter/favPersonFilter — what's actually on screen, so the lightbox opened from a card navigates the same set it was clicked from
let activeTab = 'people';
let overviewBaseList = [];
let overviewAllMedia = [];
let overviewMediaList = [];
let overviewCurrentIndex = 0;
let overviewIsPlaying = false;
let overviewIsPaused = false;
let overviewIsMuted = true;
let overviewIsShuffled = false;
let overviewImageDuration = OVERVIEW_DEFAULT_IMAGE_DURATION;
let overviewDisplayTimer = null;
let overviewPersonFilter = null;
let overviewTypeFilter = null;
let overviewFavoritesOnly = false;
// overviewMediaList is the list actually being played — sequential (server
// order) normally, or a shuffled permutation of overviewBaseList when
// overviewIsShuffled is on. Keeping a separate overviewBaseList lets
// toggling shuffle off restore true chronological order rather than
// whatever order the last shuffle left things in.
let personsRequestId = 0;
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
  searchTerm = typeof state.searchTerm === 'string' ? state.searchTerm : '';
  searchInput.value = searchTerm;
  if (typeof state.hideSingles === 'boolean') hideSinglesCheckbox.checked = state.hideSingles;
  if (typeof state.favoritesOnly === 'boolean') favoritesOnlyCheckbox.checked = state.favoritesOnly;
  if (['', 'count'].includes(state.personsSort)) personsSortSelect.value = state.personsSort;
  photoSearchTerm = typeof state.photoSearchTerm === 'string' ? state.photoSearchTerm : '';
  photoSearchInput.value = photoSearchTerm;
  mediaTagFilter = typeof state.mediaTagFilter === 'string' ? state.mediaTagFilter : null;
  mediaCoverageFilter = ['faces', 'no-faces', 'unscanned'].includes(state.mediaCoverageFilter)
    ? state.mediaCoverageFilter
    : null;
  mediaSort = ['date-desc', 'date-asc', 'name'].includes(state.mediaSort)
    ? state.mediaSort
    : 'date-desc';
  mediaSortSelect.value = mediaSort;
  mediaDensity = ['compact', 'standard', 'comfortable'].includes(state.mediaDensity)
    ? state.mediaDensity
    : 'standard';
  mediaDensitySelect.value = mediaDensity;
  mediaGrid.dataset.density = mediaDensity;
  favSort = ['date-desc', 'date-asc', 'person'].includes(state.favSort)
    ? state.favSort
    : 'date-desc';
  favSortSelect.value = favSort;
  favTypeFilter = ['image', 'video'].includes(state.favTypeFilter) ? state.favTypeFilter : null;
  favPersonFilter = typeof state.favPersonFilter === 'string' ? state.favPersonFilter : null;
  favSourceFilter = typeof state.favSourceFilter === 'string' ? state.favSourceFilter : null;
  favDateFilter = ['today', 'week', 'month', 'older'].includes(state.favDateFilter)
    ? state.favDateFilter
    : null;
  favDateFilterSelect.value = favDateFilter || '';
  overviewPersonFilter =
    typeof state.overviewPersonFilter === 'string' ? state.overviewPersonFilter : null;
  overviewTypeFilter = ['image', 'video'].includes(state.overviewTypeFilter)
    ? state.overviewTypeFilter
    : null;
  overviewFavoritesOnly = Boolean(state.overviewFavoritesOnly);
  overviewTypeFilterSelect.value = overviewTypeFilter || '';
  overviewFavoritesFilterCheckbox.checked = overviewFavoritesOnly;
  return state;
}

async function refreshStatus() {
  try {
    const status = await fetchJson('/api/media/index-status');
    statusBar.classList.remove('error');
    const state = status.error ? 'warning' : 'healthy';
    systemStatusDetails.dataset.state = state;
    systemStatusText.textContent = state;
    const parts = [`sidecar: ${status.sidecar}`, `model: ${status.model}`];
    if (status.running) {
      parts.push(`indexing: ${status.done}/${status.total} (${status.phase})`);
    } else {
      parts.push('idle');
    }
    if (status.error) parts.push(`last error: ${status.error}`);
    statusBar.textContent = parts.join(' · ');
    updateSidebarJobsIndicator(status);
    return status;
  } catch (err) {
    statusBar.classList.add('error');
    statusBar.textContent = `Status unavailable: ${err.message}`;
    systemStatusDetails.dataset.state = 'error';
    systemStatusText.textContent = 'error';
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
    const coverage = await fetchJson('/api/media/face-coverage');
    if (coverage && coverage.detected && coverage.indexed) {
      mediaCoverage = coverage;
    }
  } catch {
    coverageEl.textContent = '';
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
    const totalData = await fetchJson('/api/media/media-list?limit=1&offset=0');
    if (typeof totalData.total === 'number') libraryTotal = totalData.total;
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
  coverageEl.textContent = parts.join(' · ');
}

async function loadFavorites() {
  try {
    const data = await fetchJson('/api/media/favorites');
    favoriteUrls = new Set(data.favorites || []);
  } catch {
    favoriteUrls = new Set();
  }
}

async function toggleFav(url) {
  try {
    const data = await fetchJson('/api/media/favorites', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url }),
    });
    if (data.favorited) {
      favoriteUrls.add(url);
    } else {
      favoriteUrls.delete(url);
    }
    if (activeTab === 'favorites') {
      await refreshFavMedia(true);
    }
  } catch (err) {
    showToast(`Favorite toggle failed: ${err.message}`, 'error');
  }
}

// Passed to openLightbox()'s options.favorite (see lightbox.js) — shared
// across both call sites below since favoriteUrls/toggleFav are already
// page-wide state here, not per-grid.
const lightboxFavoriteOptions = {
  isFavorite: (url) => favoriteUrls.has(url),
  onToggleFavorite: (url) => toggleFav(url),
};
window.addEventListener('pagehide', saveBrowseState);

// ── Duplicates ──

async function refreshPersons(reset = true) {
  const offset = reset ? 0 : personsOffset;
  const requestId = ++personsRequestId;
  if (reset && persons.length === 0) renderGridSkeleton(grid, 10);
  if (!reset) personsLoadMoreBtn.disabled = true;
  try {
    const term = encodeURIComponent(searchTerm.trim());
    const minCount = hideSinglesCheckbox.checked ? '&minCount=2' : '';
    const favoritesOnly = favoritesOnlyCheckbox.checked ? '&favoritesOnly=true' : '';
    const sort = personsSortSelect.value ? `&sort=${personsSortSelect.value}` : '';
    const [data] = await Promise.all([
      fetchJson(
        `/api/media/persons?limit=${PAGE_SIZE}&offset=${offset}&search=${term}${minCount}${favoritesOnly}${sort}`,
      ),
      reset ? refreshAllPersonNames() : Promise.resolve(),
    ]);
    if (requestId !== personsRequestId) return;
    persons = reset ? data.persons || [] : persons.concat(data.persons || []);
    personsOffset = offset + (data.persons || []).length;
    personsTotal = typeof data.total === 'number' ? data.total : persons.length;
    renderPersons();
  } catch (err) {
    if (requestId !== personsRequestId) return;
    statusBar.classList.add('error');
    statusBar.textContent = `Could not load persons: ${err.message}`;
    grid.setAttribute('aria-busy', 'false');
  } finally {
    if (requestId === personsRequestId) personsLoadMoreBtn.disabled = false;
  }
}

let personNamesRequestId = 0;

async function refreshAllPersonNames() {
  const requestId = ++personNamesRequestId;
  try {
    const data = await fetchJson('/api/media/persons-names');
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
const MERGE_DATALIST_ID = 'person-merge-options';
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
    datalist = document.createElement('datalist');
    datalist.id = MERGE_DATALIST_ID;
    document.body.appendChild(datalist);
  }
  datalist.innerHTML = '';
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
    const opt = document.createElement('option');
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
    const { suggestions } = await fetchJson('/api/media/duplicate-persons');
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
  duplicateSuggestionsList.innerHTML = '';
  duplicateSuggestionsSection.hidden = visible.length === 0;
  reviewEmptyState.hidden = visible.length !== 0;
  reviewCount.hidden = visible.length === 0;
  reviewCount.textContent = String(visible.length);
  reviewCount.setAttribute(
    'aria-label',
    `${visible.length} possible duplicate${visible.length === 1 ? '' : 's'} to review`,
  );

  for (const s of visible) {
    const row = document.createElement('div');
    row.className = 'duplicate-suggestion-row';

    const imgA = document.createElement('img');
    imgA.src = s.personA.faceUrl || '';
    imgA.alt = s.personA.name;
    const imgB = document.createElement('img');
    imgB.src = s.personB.faceUrl || '';
    imgB.alt = s.personB.name;

    const names = document.createElement('span');
    names.className = 'duplicate-suggestion-names';
    names.textContent = `${s.personA.name} ↔ ${s.personB.name}`;

    const confidence = document.createElement('span');
    confidence.className = 'duplicate-suggestion-confidence';
    confidence.textContent = `${Math.round(s.confidence * 100)}% match · ${s.personA.faceCount} vs ${s.personB.faceCount} faces`;

    const mergeA = document.createElement('button');
    mergeA.type = 'button';
    mergeA.textContent = `Keep ${s.personA.name}`;
    mergeA.title = `Merge ${s.personB.name} into ${s.personA.name}`;
    mergeA.addEventListener('click', async () => {
      await mergePerson(s.personB.id, s.personA.id);
      loadDuplicateSuggestions();
    });
    const mergeB = document.createElement('button');
    mergeB.type = 'button';
    mergeB.textContent = `Keep ${s.personB.name}`;
    mergeB.title = `Merge ${s.personA.name} into ${s.personB.name}`;
    mergeB.addEventListener('click', async () => {
      await mergePerson(s.personA.id, s.personB.id);
      loadDuplicateSuggestions();
    });

    const dismissBtn = document.createElement('button');
    dismissBtn.type = 'button';
    dismissBtn.textContent = 'Keep separate';
    dismissBtn.addEventListener('click', async () => {
      try {
        await fetchJson('/api/media/duplicate-persons/dismiss', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ personAId: s.personA.id, personBId: s.personB.id }),
        });
        loadDuplicateSuggestions();
      } catch (err) {
        showToast(`Could not save review decision: ${err.message}`, 'error');
      }
    });

    row.append(imgA, imgB, names, confidence, mergeA, mergeB, dismissBtn);
    duplicateSuggestionsList.appendChild(row);
  }
}

function renderPersons() {
  buildMergeDatalist();
  grid.innerHTML = '';
  grid.setAttribute('aria-busy', 'false');
  emptyState.hidden = persons.length > 0;
  emptyState.textContent =
    personsTotal === 0
      ? searchTerm.trim() || hideSinglesCheckbox.checked || favoritesOnlyCheckbox.checked
        ? 'No persons match the current filters.'
        : 'No persons indexed yet. Add media from the Library tab.'
      : 'No persons match your search.';

  for (const person of persons) {
    grid.appendChild(renderPersonCard(person));
  }

  personsLoadMoreBtn.hidden = personsOffset >= personsTotal;
}

function renderPersonCard(person) {
  const card = document.createElement('div');
  card.className = 'person-card';

  const img = document.createElement('img');
  img.src = person.faceUrl || '';
  img.alt = person.name || person.id;
  img.loading = 'lazy';
  img.tabIndex = 0;
  img.setAttribute('role', 'button');
  img.title = `View all media for ${person.name || person.id}`;
  const openDetail = () => {
    saveBrowseState();
    window.location.href = `/person.html?id=${encodeURIComponent(person.id)}`;
  };
  img.addEventListener('click', openDetail);
  img.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      openDetail();
    }
  });
  card.appendChild(img);

  // Corner badge, not gated behind opening person.html or the "Favorites
  // only" toolbar filter — visible at a glance in the normal grid, same
  // idea as the media grid's own per-file ★ (see toggleFav()) but for a
  // whole person.
  const favBtn = document.createElement('button');
  favBtn.type = 'button';
  favBtn.className = 'person-fav-btn';
  const setFavBtnState = (favorited) => {
    favBtn.setAttribute('aria-pressed', String(favorited));
    favBtn.textContent = favorited ? '★' : '☆';
    favBtn.title = favorited
      ? `Remove ${person.name || person.id} from favorites`
      : `Favorite ${person.name || person.id}`;
  };
  setFavBtnState(Boolean(person.favorite));
  favBtn.addEventListener('click', (e) => {
    e.stopPropagation(); // sits over the image, which opens the detail page on click
    togglePersonFavorite(person.id, setFavBtnState);
  });
  card.appendChild(favBtn);

  // Name sits as plain text until the pencil is clicked — same rename-in-
  // place idea as person.js's #person-rename-row, so the always-visible
  // input+Save that used to live on every idle card is gone.
  const nameRow = document.createElement('div');
  nameRow.className = 'name-row';

  const nameLabel = document.createElement('span');
  nameLabel.className = 'person-card-name';
  nameLabel.textContent = person.name || person.id;
  nameRow.appendChild(nameLabel);

  const renameBtn = document.createElement('button');
  renameBtn.type = 'button';
  renameBtn.className = 'rename-btn';
  renameBtn.title = `Rename ${person.name || person.id}`;
  renameBtn.setAttribute('aria-label', `Rename ${person.name || person.id}`);
  renameBtn.innerHTML = '&#9998;';
  nameRow.appendChild(renameBtn);

  card.appendChild(nameRow);

  const renameRow = document.createElement('div');
  renameRow.className = 'name-row';
  renameRow.hidden = true;

  const nameInput = document.createElement('input');
  nameInput.type = 'text';
  nameInput.value = person.name || '';
  nameInput.placeholder = person.id;
  renameRow.appendChild(nameInput);

  const saveBtn = document.createElement('button');
  saveBtn.textContent = 'Save';
  saveBtn.onclick = () => renamePerson(person.id, nameInput.value);
  renameRow.appendChild(saveBtn);

  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.textContent = 'Cancel';
  cancelBtn.onclick = () => {
    nameInput.value = person.name || '';
    renameRow.hidden = true;
    nameRow.hidden = false;
  };
  renameRow.appendChild(cancelBtn);

  renameBtn.addEventListener('click', () => {
    nameRow.hidden = true;
    renameRow.hidden = false;
    nameInput.focus();
    nameInput.select();
  });
  nameInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') saveBtn.onclick();
    else if (e.key === 'Escape') cancelBtn.onclick();
  });

  card.appendChild(renameRow);

  const footer = document.createElement('div');
  footer.className = 'person-card-footer';

  const meta = document.createElement('div');
  meta.className = 'person-meta';
  const confidenceValue =
    typeof person.confidence === 'number' ? `${Math.round(person.confidence * 100)}%` : '—';
  const faceCountEl = document.createElement('span');
  faceCountEl.textContent = `${person.count} face${person.count === 1 ? '' : 's'}`;
  meta.appendChild(faceCountEl);

  const confidenceEl = document.createElement('span');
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
  const moreBtn = document.createElement('button');
  moreBtn.type = 'button';
  moreBtn.className = 'person-more-btn';
  moreBtn.title = `More actions for ${person.name || person.id}`;
  moreBtn.setAttribute('aria-label', `More actions for ${person.name || person.id}`);
  moreBtn.setAttribute('aria-haspopup', 'true');
  moreBtn.setAttribute('aria-expanded', 'false');
  moreBtn.textContent = '⋯';
  footer.appendChild(moreBtn);

  card.appendChild(footer);

  const actions = document.createElement('div');
  actions.className = 'person-actions';
  actions.hidden = true;
  // Without this, a click landing inside the menu (typing into mergeInput,
  // clicking Delete) would bubble to the document-level listener below and
  // close the menu out from under it before its own handler even ran.
  actions.addEventListener('click', (e) => e.stopPropagation());

  const mergeInput = document.createElement('input');
  mergeInput.type = 'text';
  mergeInput.placeholder = 'Merge into…';
  mergeInput.setAttribute('list', MERGE_DATALIST_ID);
  mergeInput.setAttribute('aria-label', `Merge ${person.name || person.id} into another person`);
  // Same shape as person.js's "Move to…" input: fires only once the typed
  // text resolves to a real (and different) person, so mid-typing
  // keystrokes never trigger it — merging someone into themselves is
  // meaningless, so that resolves but is treated the same as unresolved.
  mergeInput.addEventListener('change', () => {
    const targetId = mergeNameToId.get(mergeInput.value);
    if (targetId && targetId !== person.id) mergePerson(person.id, targetId);
    else mergeInput.value = '';
  });
  actions.appendChild(mergeInput);

  const deleteBtn = document.createElement('button');
  deleteBtn.textContent = 'Delete';
  deleteBtn.className = 'danger';
  deleteBtn.onclick = () => deletePerson(person.id, person.name || person.id);
  actions.appendChild(deleteBtn);

  card.appendChild(actions);

  moreBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    const opening = actions.hidden;
    closeOpenCardMenu();
    if (opening) {
      actions.hidden = false;
      moreBtn.setAttribute('aria-expanded', 'true');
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
  openCardMenu.moreBtn.setAttribute('aria-expanded', 'false');
  openCardMenu = null;
}
document.addEventListener('click', closeOpenCardMenu);
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') closeOpenCardMenu();
});

async function renamePerson(id, name) {
  const trimmed = name.trim();
  if (!trimmed) return;
  try {
    await fetchJson(`/api/media/persons/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: trimmed }),
    });
    await refreshPersons();
  } catch (err) {
    showToast(`Rename failed: ${err.message}`, 'error');
  }
}

// Toggle-only, same contract as PATCH /persons/:id documents (the
// `favorite` value itself is ignored, only its presence matters) — mirrors
// person.js's togglePersonFavorite() but updates the calling card's own
// button in place instead of a single page-level one.
async function togglePersonFavorite(id, onDone) {
  try {
    const result = await fetchJson(`/api/media/persons/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ favorite: true }),
    });
    onDone(result.favorite);
    // Only refetches when the "Favorites only" filter is on — unfavoriting
    // a card there should drop it from view; otherwise the star flipping
    // in place (onDone above) is the only visible change needed.
    if (favoritesOnlyCheckbox.checked) await refreshPersons();
  } catch (err) {
    showToast(`Could not update favorite: ${err.message}`, 'error');
  }
}

async function mergePerson(sourceId, targetId) {
  if (!window.confirm('Merge this person into the selected one? This cannot be undone.')) {
    renderPersons();
    return;
  }
  try {
    await fetchJson(`/api/media/persons/${encodeURIComponent(sourceId)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mergeInto: targetId }),
    });
    await refreshPersons();
  } catch (err) {
    showToast(`Merge failed: ${err.message}`, 'error');
  }
}

async function deletePerson(id, label) {
  if (!window.confirm(`Delete "${label}"? This cannot be undone.`)) return;
  try {
    await fetchJson(`/api/media/persons/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
    await refreshPersons();
  } catch (err) {
    showToast(`Delete failed: ${err.message}`, 'error');
  }
}

// Returns true only once the file is actually gone — the lightbox's own
// delete shortcut (lightbox.js's options.delete.onDelete) needs that to
// know whether to advance/close, versus a cancelled confirm() or a failed
// request where nothing actually changed.
async function deleteMediaFile(url) {
  const label = decodeURIComponent(url.split('/').pop() || url);
  if (!window.confirm(`Delete "${label}"? This removes the file from disk and cannot be undone.`))
    return false;
  try {
    await fetchJson('/api/media/media', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url }),
    });
    await refreshCoverage();
    await refreshMedia();
    if (activeTab === 'favorites') await refreshFavMedia(true);
    await refreshPersons();
    return true;
  } catch (err) {
    showToast(`Delete failed: ${err.message}`, 'error');
    return false;
  }
}

async function startScan() {
  scanBtn.disabled = true;
  try {
    const result = await fetchJson('/api/media/index-faces', {
      method: 'POST',
    });
    statusBar.textContent = `Indexing started: ${result.total} files queued…`;
    pollWhileIndexing();
  } catch (err) {
    showToast(`Could not start indexing: ${err.message}`, 'error');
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
    document.getElementById('sidebar'),
    document.getElementById('sidebar-backdrop'),
    document.getElementById('main-content'),
  ]);
  background.delete(addMediaDialog);

  for (const element of background) {
    if (!element) continue;
    if (isInert) {
      if (!addMediaBackgroundState.has(element)) {
        addMediaBackgroundState.set(element, {
          inert: Boolean(element.inert),
          ariaHidden: element.getAttribute('aria-hidden'),
        });
      }
      element.inert = true;
      element.setAttribute('aria-hidden', 'true');
    } else {
      const previousState = addMediaBackgroundState.get(element);
      if (!previousState) continue;
      element.inert = previousState.inert;
      const previousAriaHidden = previousState.ariaHidden;
      if (previousAriaHidden === null || previousAriaHidden === undefined) {
        element.removeAttribute('aria-hidden');
      } else {
        element.setAttribute('aria-hidden', previousAriaHidden);
      }
    }
  }
  if (!isInert) addMediaBackgroundState.clear();
}

function trapAddMediaDialogFocus(event) {
  if (event.key !== 'Tab') return;
  const focusable = [
    ...addMediaDialog.querySelectorAll(
      'button:not(:disabled), input:not(:disabled), select:not(:disabled), [tabindex]:not([tabindex="-1"])',
    ),
  ].filter((element) => !element.hidden && element.getAttribute('aria-hidden') !== 'true');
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
        statusEl.classList.add('error');
        statusEl.textContent = 'Could not confirm indexing finished — check status above.';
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
      statusEl.classList.add('error');
      statusEl.textContent = `Indexing failed: ${status.error}`;
    } else {
      statusEl.classList.remove('error');
      statusEl.classList.add('success');
      statusEl.textContent = 'Indexing complete — see persons below.';
    }
  }
}

async function startDownload() {
  const url = downloadUrlInput.value.trim();
  if (!url) return;
  downloadBtn.disabled = true;
  downloadStatus.classList.remove('error', 'success');
  downloadStatus.textContent = 'Downloading…';
  try {
    const quality = downloadQualitySelect.value || undefined;
    const result = await fetchJson('/tiktok/download', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url, quality }),
    });
    const count = result.files?.length || 0;
    downloadStatus.classList.add('success');
    downloadStatus.textContent = `Saved ${count} file${count === 1 ? '' : 's'}, indexing…`;
    downloadUrlInput.value = '';
    pendingIndexingStatusEl = downloadStatus;
    await refreshMedia();
    pollWhileIndexing();
  } catch (err) {
    downloadStatus.classList.add('error');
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
    const progress = await fetchJson('/tiktok/download-profile/status');
    if (!isActive() || !progress.running) return;
    if (progressEl) {
      progressEl.hidden = false;
      progressEl.max = progress.total;
      progressEl.value = progress.done;
    }
    statusEl.textContent =
      `Downloading @${progress.username}'s profile… ${progress.done}/${progress.total}` +
      ` (${progress.downloaded} new, ${progress.skipped} skipped` +
      (progress.failed ? `, ${progress.failed} failed` : '') +
      ')';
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
  const who = run.trigger === 'favorites' ? run.username : `@${run.username}`;
  let outcome =
    `${run.downloaded} new, ${run.skipped} skipped` + (run.failed ? `, ${run.failed} failed` : '');
  if (run.error) outcome += ` — ${run.error}`;
  return `${when} — ${who}: ${outcome}`;
}

function renderDownloadHistory(runs) {
  downloadHistoryList.innerHTML = '';
  if (!runs.length) {
    const li = document.createElement('li');
    li.textContent = 'No runs yet.';
    downloadHistoryList.appendChild(li);
    return;
  }
  for (const run of runs) {
    const li = document.createElement('li');
    li.textContent = formatDownloadHistoryEntry(run);
    if (!run.ok) li.classList.add('failed');
    downloadHistoryList.appendChild(li);
  }
}

async function toggleDownloadHistory() {
  const opening = downloadHistoryList.hidden;
  downloadHistoryList.hidden = !opening;
  if (!opening) return;
  try {
    const { runs } = await fetchJson('/tiktok/download-history');
    renderDownloadHistory(runs);
  } catch (err) {
    downloadHistoryList.innerHTML = '';
    const li = document.createElement('li');
    li.textContent = `Couldn't load run history: ${err.message}`;
    li.classList.add('failed');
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
  downloadProfileStatus.classList.remove('error', 'success');
  downloadProfileStatus.textContent = `Downloading @${username}'s profile…`;
  let pollActive = true;
  const progressTimer = setInterval(
    () =>
      pollDownloadProfileProgress(downloadProfileStatus, downloadProfileProgress, () => pollActive),
    1000,
  );
  try {
    const quality = downloadQualitySelect.value || undefined;
    const result = await fetchJson('/tiktok/download-profile', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, quality }),
    });
    pollActive = false; // before writing the result below — see pollDownloadProfileProgress's own comment
    downloadProfileStatus.classList.add('success');
    downloadProfileStatus.textContent = `@${result.username}: downloaded ${result.downloaded}, skipped ${result.skipped} already-saved${result.failed.length ? `, ${result.failed.length} failed` : ''}.`;
    if (result.downloaded > 0) {
      pendingIndexingStatusEl = downloadProfileStatus;
      await refreshMedia();
      pollWhileIndexing();
    }
  } catch (err) {
    pollActive = false;
    downloadProfileStatus.classList.add('error');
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
// ── Sidebar toggle ── (shared with person.html — see common.js)
wireSidebarToggle();

// ── Tab switching ──
const sidebarItems = document.querySelectorAll('.sidebar-item');
const tabContents = document.querySelectorAll('.tab-content');

function nextTabRenderBoundary() {
  return new Promise((resolve) => {
    if (typeof window.requestAnimationFrame === 'function') {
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
    item.classList.toggle('active', isActive);
    // aria-current="page" is the current-page semantic screen readers
    // expect from a nav — .active alone is purely visual. Set (not just
    // toggled off) since a plain removeAttribute on the inactive ones
    // would leave the attribute present-but-false, which some assistive
    // tech still announces as "current."
    if (isActive) item.setAttribute('aria-current', 'page');
    else item.removeAttribute('aria-current');
  });
  tabContents.forEach((content) => {
    content.classList.toggle('active', content.id === `tab-${tab}`);
  });
  if (tab !== 'photos') updateMediaDateIndicator(); // hides it immediately

  let loader = Promise.resolve();
  if (tab === 'people') {
    loader = Promise.all([refreshPersons(true), loadDuplicateSuggestions()]);
  } else if (tab === 'review') {
    loader = loadDuplicateSuggestions();
  } else if (tab === 'photos') {
    loader = refreshMedia(true);
  } else if (tab === 'favorites') {
    loader = refreshFavMedia(true);
  } else if (tab === 'albums') {
    loader = loadAlbums();
  } else if (tab === 'duplicates') {
    loader = loadDuplicateScanStatus();
  } else if (tab === 'following') {
    loader = loadFollowingIfNeeded();
  } else if (tab === 'overview') {
    loader = startOverview();
  }
  if (tab !== 'overview' && overviewIsPlaying) stopOverview();
  return Promise.resolve(loader).then(nextTabRenderBoundary);
}

// ── Overview — rolling media player (public/index.html #tab-overview) ──
// See plans/overview-media-player.md for the design this follows.

function updateOverviewShuffleBtn() {
  overviewShuffleBtn.setAttribute('aria-pressed', String(overviewIsShuffled));
  overviewShuffleBtn.classList.toggle('active', overviewIsShuffled);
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
    const total = typeof data.total === 'number' ? data.total : files.length;
    if (!data.files || !data.files.length || offset >= total) break;
  }
  overviewAllMedia = files;
  renderOverviewPersonFilterOptions();
  applyOverviewFilters(false);
}

function overviewPersonLabel(file) {
  return file.author?.handle || file.author?.name || 'Unknown';
}

function renderOverviewPersonFilterOptions() {
  const labels = Array.from(new Set(overviewAllMedia.map(overviewPersonLabel))).sort((a, b) =>
    a.localeCompare(b),
  );
  overviewPersonFilterSelect.innerHTML = '';
  const allOpt = document.createElement('option');
  allOpt.value = '';
  allOpt.textContent = 'All people';
  overviewPersonFilterSelect.appendChild(allOpt);
  for (const label of labels) {
    const opt = document.createElement('option');
    opt.value = label;
    opt.textContent = label;
    overviewPersonFilterSelect.appendChild(opt);
  }
  overviewPersonFilterSelect.value = labels.includes(overviewPersonFilter)
    ? overviewPersonFilter
    : '';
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
    ? 'No media matches the selected Overview filters.'
    : 'No media to play yet — download something or drop files into ROLLCALL_MEDIA_DIR.';
  if (!overviewMediaList.length) {
    clearOverviewTimer();
    overviewVideo.pause();
    overviewVideo.hidden = true;
    overviewImage.hidden = true;
    overviewCaption.hidden = true;
    overviewCounter.textContent = '0 / 0';
  } else if (renderCurrent && activeTab === 'overview' && overviewIsPlaying) {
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
  if (file.type === 'video') {
    // onended (renderOverviewItem) drives normal advancement for a video —
    // this timer is only the cap / stall watchdog, so it must never arm
    // earlier than the cap or it races onended at the end of every short
    // video.
    return OVERVIEW_MAX_VIDEO_DURATION;
  }
  return overviewImageDuration;
}

function updateOverviewMuteBtn() {
  overviewMuteBtn.textContent = overviewIsMuted ? '\u{1F507}' : '\u{1F50A}';
  overviewMuteBtn.setAttribute('aria-pressed', String(overviewIsMuted));
  overviewMuteBtn.setAttribute('aria-label', overviewIsMuted ? 'Unmute' : 'Mute');
  overviewMuteBtn.title = overviewIsMuted ? 'Unmute' : 'Mute';
  overviewVideo.muted = overviewIsMuted;
}

function updateOverviewPlayBtn() {
  const playing = overviewIsPlaying && !overviewIsPaused;
  overviewPlayBtn.textContent = playing ? '❚❚' : '▶';
  overviewPlayBtn.setAttribute('aria-pressed', String(playing));
  overviewPlayBtn.setAttribute('aria-label', playing ? 'Pause slideshow' : 'Play slideshow');
  overviewPlayBtn.title = playing ? 'Pause slideshow' : 'Play slideshow';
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
  overviewCaption.innerHTML = '';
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

  if (file.type === 'video') {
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
    overviewVideo.removeAttribute('src');
    overviewImage.hidden = false;
    overviewImage.alt = decodeURIComponent(file.url.split('/').pop() || file.url);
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
      overviewCounter.textContent = '0 / 0';
      return;
    }
  }
  overviewEmptyState.hidden = overviewMediaList.length > 0;
  if (!overviewMediaList.length) {
    overviewCounter.textContent = '0 / 0';
    return;
  }
  // The user may have switched tabs while the library loaded — switchTab's
  // stopOverview() only fires once overviewIsPlaying is already true, so it
  // ran (if at all) before this function ever set it. Check directly.
  if (activeTab !== 'overview') return;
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

// ── Init ──
(async function init() {
  const params = new URLSearchParams(window.location.search);
  const browseState = restoreBrowseState();
  const revealUrl = params.get('reveal');
  if (revealUrl) {
    photoSearchTerm = decodeURIComponent(revealUrl.split('/').pop() || revealUrl);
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
  const requestedTab = params.get('tab') || browseState.activeTab;
  if (
    [
      'people',
      'review',
      'photos',
      'albums',
      'favorites',
      'duplicates',
      'following',
      'overview',
    ].includes(requestedTab)
  ) {
    await switchTab(requestedTab);
  }

  // ?tag= is the Photos-tab equivalent — lets the command palette (see
  // command-palette.js) link straight into a filtered tag from any page
  // without duplicating its filter-switching logic client-side. Only
  // meaningful alongside ?tab=photos; harmless no-op otherwise since
  // setTagFilter's refresh only affects mediaTagFilter/mediaFiles.
  const requestedTag = params.get('tag');
  if (requestedTag && activeTab === 'photos') {
    setTagFilter(requestedTag);
  }

  // ?focus=search — the "/" shortcut's landing point when triggered from
  // person.html (which has no local search input of its own, see
  // person.js). requestedTab above already defaults People into view
  // (its "if" only switches away from it), so this just needs to focus.
  if (params.get('focus') === 'search') {
    searchInput.focus();
  }

  if (
    (params.get('restore') === '1' || !params.has('tab')) &&
    Number.isFinite(browseState.scrollY)
  ) {
    window.scrollTo?.(0, browseState.scrollY);
  }
})();
