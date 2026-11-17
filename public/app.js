'use strict';
/* global confirmPersonMerge */
/* global readBrowseContext, writeBrowseContext, renderGridSkeleton */
/* global loadAlbums */
/* global refreshFavMedia, loadInbox */
/* global loadDuplicateScanStatus */
/* global loadFollowingIfNeeded */
/* global refreshMedia, setTagFilter, updateMediaDateIndicator */
/* global savedCollections, applySavedCollection */
/* global startOverview, stopOverview, overviewIsPlaying */
/* global loadMaintenanceStatus */
/* exported dupScanBtn, dupScanStatusEl, dupBulkDeleteBtn */
/* exported dupGroupsEl, dupEmptyState, dupBulkBarEl, dupBulkCountEl */
/* exported savedCollectionSelect, saveCollectionBtn, deleteCollectionBtn */
/* exported mediaEmptyState, mediaTagListEl, mediaTagFilterEl */
/* exported mediaCoverageFilterEl, mediaDateIndicatorEl, mediaLoadMoreBtn */
/* exported mediaTypeFilterEl, mediaTypeSummaryEl */
/* exported mediaSelectToggle, mediaBulkBarEl, mediaBulkCountEl */
/* exported lightboxFavoriteOptions, deleteMediaFile */
/* exported photoSearchTerm, mediaView, mediaSort, mediaDensity */
/* exported mediaTagFilter, mediaCoverageFilter, mediaVaultFilter, mediaTypeFilter */
/* exported uploadMedia */
/* exported toggleVaultTrash, restoreVaultItem */
/* exported vaultTrashToggle */
/* exported OVERVIEW_DEFAULT_IMAGE_DURATION, OVERVIEW_MAX_VIDEO_DURATION */
/* exported OVERVIEW_INTERVAL_OPTIONS_MS, OVERVIEW_MEDIA_PAGE_SIZE */
/* exported followingUsernameInput, followingLoadBtn, followingStatusEl */
/* exported followingListEl, followingMoreBtn, followingEmptyState */
/* exported favPill, favMediaGrid, favEmptyState, favPersonFilterSelect */
/* exported favSourceFilterSelect, favTypeFilterEl */
/* exported favoriteMediaFiles, favVisibleFiles, favMediaRequestId */
/* exported albumsGrid, albumsEmptyState */
/* exported overviewFullscreenBtn, overviewNextBtn, overviewPrevBtn */
/* exported overviewVideo, overviewImage, overviewCaption, overviewCounter */
/* exported overviewEmptyState, overviewMuteBtn, overviewShuffleBtn */
/* exported overviewPlayBtn, overviewIntervalSelect, overviewPlayerEl */
/* exported overviewPersonFilterSelect, overviewTypeFilterSelect */
/* exported overviewFavoritesFilterCheckbox */
/* exported overviewPersonFilter, overviewTypeFilter, overviewFavoritesOnly */
/* exported searchTerm, searchDebounce */
/* exported mediaBulkFavoriteBtn, mediaBulkVaultBtn, mediaBulkDeleteBtn */
/* exported vaultLockScreen, mediaLibraryContent, vaultLockBtn */
/* exported vaultUnlockForm, vaultUnlockPassword, vaultUnlockStatus */
/* exported startScan, openAddMediaDialog, closeAddMediaDialog, trapAddMediaDialogFocus */
/* exported startDownload, startProfileDownload, toggleDownloadHistory */
/* exported addMediaBtn, addMediaCloseBtn, downloadHistoryToggle */
/* exported reviewRefreshBtn */
/* exported albumSearchInput */

const statusBar = document.getElementById('status-bar');
const coverageEl = document.getElementById('coverage');
const grid = document.getElementById('persons-grid');
const emptyState = document.getElementById('empty-state');
const unknownPersonsGrid = document.getElementById('unknown-persons-grid');
const unknownEmptyState = document.getElementById('unknown-empty-state');
const unknownLoadMoreBtn = document.getElementById('unknown-load-more');
const unknownCount = document.getElementById('unknown-count');
const searchInput = document.getElementById('search');
const hideSinglesCheckbox = document.getElementById('hide-singles');
const favoritesOnlyCheckbox = document.getElementById('favorites-only');
/* exported personsDateFilterSelect, mediaDateFilterSelect */
const personsDateFilterSelect = document.getElementById('persons-date-filter');
const mediaDateFilterSelect = document.getElementById('media-date-filter');
const personsSortSelect = document.getElementById('persons-sort');
const addMediaBtn = document.getElementById('add-media-btn');
const addMediaDialog = document.getElementById('add-media-dialog');
const addMediaCloseBtn = document.getElementById('add-media-close-btn');
const scanBtn = document.getElementById('scan-btn');
const mediaUploadInput = document.getElementById('media-upload-input');
const mediaUploadBtn = document.getElementById('media-upload-btn');
const mediaUploadStatus = document.getElementById('media-upload-status');
const vaultTrashToggle = document.getElementById('vault-trash-toggle');
const vaultTrashList = document.getElementById('vault-trash-list');
const vaultTrashStatus = document.getElementById('vault-trash-status');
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
const reviewUnknownSection = document.getElementById('review-unknown-section');
const reviewUnknownHeading = document.getElementById('review-unknown-heading');
const reviewUnknownGrid = document.getElementById('review-unknown-grid');
const reviewUnknownLoadMoreBtn = document.getElementById('review-unknown-load-more');
const reviewPersonFilter = document.getElementById('review-person-filter');
reviewPersonFilter.value ||= 'unreviewed';
const reviewSelectAll = document.getElementById('review-select-all');
const reviewSelectedCount = document.getElementById('review-selected-count');
const reviewMergeTarget = document.getElementById('review-merge-target');
const reviewBulkMerge = document.getElementById('review-bulk-merge');
const reviewBulkDelete = document.getElementById('review-bulk-delete');
const mediaGrid = document.getElementById('media-grid');
const mediaEmptyState = document.getElementById('media-empty-state');
const mediaScopeLabel = document.getElementById('media-scope-label');
const mediaTagListEl = document.getElementById('media-tag-list');
const mediaTagFilterEl = document.getElementById('media-tag-filter');
const mediaCoverageFilterEl = document.getElementById('media-coverage-filter');
const mediaTypeFilterEl = document.getElementById('media-type-filter');
const mediaTypeSummaryEl = document.getElementById('media-type-summary');
const mediaDateIndicatorEl = document.getElementById('media-date-indicator');
const personsLoadMoreBtn = document.getElementById('persons-load-more');
const mediaLoadMoreBtn = document.getElementById('media-load-more');
const photoSearchInput = document.getElementById('photo-search');
const mediaViewSelect = document.getElementById('media-view');
const mediaSortSelect = document.getElementById('media-sort');
const mediaDensitySelect = document.getElementById('media-density');
const savedCollectionSelect = document.getElementById('saved-collection');
const saveCollectionBtn = document.getElementById('save-collection-btn');
const deleteCollectionBtn = document.getElementById('delete-collection-btn');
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
const mediaBulkVaultBtn = document.getElementById('media-bulk-vault');
const mediaBulkDeleteBtn = document.getElementById('media-bulk-delete');
const vaultLockScreen = document.getElementById('vault-lock-screen');
const mediaLibraryContent = document.getElementById('media-library-content');
const vaultLockBtn = document.getElementById('vault-lock-btn');
const vaultUnlockForm = document.getElementById('vault-unlock-form');
const vaultUnlockPassword = document.getElementById('vault-unlock-password');
const vaultUnlockStatus = document.getElementById('vault-unlock-status');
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
let unknownPersons = [];
let unknownPersonsOffset = 0;
let unknownPersonsTotal = 0;
let unknownPersonsRequestId = 0;
let reviewUnknownPersons = [];
let reviewUnknownOffset = 0;
let reviewUnknownTotal = 0;
let reviewUnknownRequestId = 0;
const reviewSelectedIds = new Set();
let reviewBulkBusy = false;
let duplicateSuggestions = [];
let allPersonNames = [];
let searchTerm = '';
let searchDebounce = null;
let favoriteUrls = new Set();
// photoSearchTerm/mediaView/mediaSort/mediaDensity/mediaTagFilter/mediaCoverageFilter
// stay declared here rather than in photos-tab.js (which owns the rest of
// the Photos/Library tab's state and rendering) because restoreBrowseState()
// below writes to them synchronously during init()'s pre-first-await
// section — at that point in a real page load, index.html has only run
// this script tag so far, not photos-tab.js's (script tags execute in
// document order), so a declaration living there wouldn't exist yet.
let photoSearchTerm = '';
let mediaView = 'date';
let mediaSort = 'date-desc';
let mediaDensity = 'standard';
let mediaTagFilter = null;
let mediaCoverageFilter = null; // null | "faces" | "no-faces" | "unscanned" — see photos-tab.js's renderMediaCoverageFilterBar
let mediaVaultFilter = null; // null | "vaulted" | "unvaulted" — see photos-tab.js
let mediaTypeFilter = null; // null | "image" | "video" — see photos-tab.js
let favoriteMediaFiles = [];
let favSort = 'date-desc'; // "date-desc" | "date-asc" | "person"
let favTypeFilter = null; // null | "image" | "video"
let favPersonFilter = null; // null | the exact label renderFavPersonLabel() produced
let favSourceFilter = null;
let favDateFilter = null;
let favVisibleFiles = []; // favoriteMediaFiles after favSort/favTypeFilter/favPersonFilter — what's actually on screen, so the lightbox opened from a card navigates the same set it was clicked from
let activeTab = 'people';
// overviewPersonFilter/overviewTypeFilter/overviewFavoritesOnly stay
// declared here (not in overview-tab.js, which owns the rest of the
// Overview tab's state and rendering) for the same reason as
// photoSearchTerm et al above: restoreBrowseState() writes them
// synchronously during init()'s pre-first-await section, before
// overview-tab.js's own script tag has run.
let overviewPersonFilter = null;
let overviewTypeFilter = null;
let overviewFavoritesOnly = false;
let personsRequestId = 0;
let favMediaRequestId = 0;
let mediaCoverage = { indexed: [], detected: [] };
function saveBrowseState() {
  writeBrowseContext({
    activeTab,
    reviewQueue,
    searchTerm,
    hideSingles: hideSinglesCheckbox.checked,
    favoritesOnly: favoritesOnlyCheckbox.checked,
    personsSort: personsSortSelect.value,
    personsDateFilter: personsDateFilterSelect.value,
    mediaDateFilter: mediaDateFilterSelect.value,
    photoSearchTerm,
    mediaTagFilter,
    mediaCoverageFilter,
    mediaVaultFilter,
    mediaTypeFilter,
    mediaView,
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
  reviewQueue = state.reviewQueue === 'matches' ? 'matches' : 'unknown';
  searchTerm = typeof state.searchTerm === 'string' ? state.searchTerm : '';
  searchInput.value = searchTerm;
  if (typeof state.hideSingles === 'boolean') hideSinglesCheckbox.checked = state.hideSingles;
  if (typeof state.favoritesOnly === 'boolean') favoritesOnlyCheckbox.checked = state.favoritesOnly;
  if (['', 'count', 'latest'].includes(state.personsSort)) {
    personsSortSelect.value = state.personsSort;
  }
  for (const [select, value] of [
    [personsDateFilterSelect, state.personsDateFilter],
    [mediaDateFilterSelect, state.mediaDateFilter],
  ]) {
    select.value = ['today', 'week', 'month', 'older'].includes(value) ? value : '';
  }
  photoSearchTerm = typeof state.photoSearchTerm === 'string' ? state.photoSearchTerm : '';
  photoSearchInput.value = photoSearchTerm;
  mediaTagFilter = typeof state.mediaTagFilter === 'string' ? state.mediaTagFilter : null;
  mediaCoverageFilter = ['faces', 'no-faces', 'unscanned'].includes(state.mediaCoverageFilter)
    ? state.mediaCoverageFilter
    : null;
  mediaVaultFilter = ['vaulted', 'unvaulted'].includes(state.mediaVaultFilter)
    ? state.mediaVaultFilter
    : null;
  mediaTypeFilter = ['image', 'video'].includes(state.mediaTypeFilter)
    ? state.mediaTypeFilter
    : null;
  mediaView = ['date', 'grid'].includes(state.mediaView) ? state.mediaView : 'date';
  mediaViewSelect.value = mediaView;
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
  return window.rollcallSidebar.refreshStatus();
}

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
  coverageEl.textContent = `All media: ${parts.join(' · ')}`;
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
    const date = personsDateFilterSelect.value
      ? `&date=${personsDateFilterSelect.value}${personsDateFilterSelect.value === 'today' ? `&dateOffset=${new Date().getTimezoneOffset()}` : ''}`
      : '';
    const sort = personsSortSelect.value ? `&sort=${personsSortSelect.value}` : '';
    const [data] = await Promise.all([
      fetchJson(
        `/api/media/persons?limit=${PAGE_SIZE}&offset=${offset}&search=${term}${minCount}${favoritesOnly}${sort}${date}`,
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

// An unknown person is one whose name was generated by Rollcall, not simply
// someone whose visible text happens to match "Person N". The server owns
// that distinction so custom names and legacy index records stay correct.
async function refreshUnknownPersons(reset = true) {
  const offset = reset ? 0 : unknownPersonsOffset;
  const requestId = ++unknownPersonsRequestId;
  unknownLoadMoreBtn.disabled = true;
  try {
    const data = await fetchJson(
      `/api/media/persons?limit=${PAGE_SIZE}&offset=${offset}&unidentified=true&sort=count`,
    );
    // A newer refresh (e.g. a rename's reset) supersedes this one; applying
    // its page would append to, or advance the offset of, the wrong list.
    if (requestId !== unknownPersonsRequestId) return;
    unknownPersons = reset ? data.persons || [] : unknownPersons.concat(data.persons || []);
    unknownPersonsOffset = offset + (data.persons || []).length;
    unknownPersonsTotal = typeof data.total === 'number' ? data.total : unknownPersons.length;
    renderUnknownPersons();
    if (activeTab === 'review') await refreshReviewUnknownPersons(true);
  } catch (err) {
    if (requestId !== unknownPersonsRequestId) return;
    // A failed inbox refresh must not erase a previously rendered queue.
    if (!unknownPersons.length) {
      unknownPersonsGrid.setAttribute('aria-busy', 'false');
      unknownEmptyState.hidden = false;
      unknownEmptyState.textContent = `Could not load unknown people: ${err.message}`;
    }
  } finally {
    if (requestId === unknownPersonsRequestId) {
      unknownLoadMoreBtn.disabled = false;
    }
  }
}

function renderUnknownPersons() {
  buildMergeDatalist();
  unknownPersonsGrid.innerHTML = '';
  unknownPersonsGrid.setAttribute('aria-busy', 'false');
  unknownEmptyState.hidden = unknownPersons.length > 0;
  unknownEmptyState.textContent =
    'Everyone is named. Newly detected, auto-labelled people will appear here.';
  unknownPersons.forEach((person) => unknownPersonsGrid.appendChild(renderPersonCard(person)));
  unknownLoadMoreBtn.hidden = unknownPersonsOffset >= unknownPersonsTotal;
  unknownCount.hidden = unknownPersonsTotal === 0;
  unknownCount.textContent = String(unknownPersonsTotal);
  unknownCount.setAttribute(
    'aria-label',
    `${unknownPersonsTotal} unknown ${unknownPersonsTotal === 1 ? 'person' : 'people'}`,
  );
}

async function refreshReviewUnknownPersons(reset = true) {
  if (reset) reviewSelectedIds.clear();
  const offset = reset ? 0 : reviewUnknownOffset;
  const requestId = ++reviewUnknownRequestId;
  reviewUnknownLoadMoreBtn.disabled = true;
  try {
    const data = await fetchJson(
      `/api/media/persons?limit=${PAGE_SIZE}&offset=${offset}&unidentified=true&qualityReview=${reviewPersonFilter.value}&sort=count`,
    );
    if (requestId !== reviewUnknownRequestId) return;
    reviewUnknownPersons = reset
      ? data.persons || []
      : reviewUnknownPersons.concat(data.persons || []);
    reviewUnknownOffset = offset + (data.persons || []).length;
    reviewUnknownTotal = typeof data.total === 'number' ? data.total : reviewUnknownPersons.length;
    renderReviewUnknownPeople();
  } catch (err) {
    if (requestId === reviewUnknownRequestId)
      showToast(`Could not load quality review: ${err.message}`, 'error');
  } finally {
    if (requestId === reviewUnknownRequestId) reviewUnknownLoadMoreBtn.disabled = false;
  }
}

function renderReviewUnknownPeople() {
  reviewUnknownGrid.innerHTML = '';
  reviewUnknownSection.hidden = reviewUnknownPersons.length === 0;
  // The queue title above already says "Unknown people"; this only counts.
  reviewUnknownHeading.textContent = `${reviewUnknownTotal} ${reviewUnknownTotal === 1 ? 'person' : 'people'} to review`;
  for (const person of reviewUnknownPersons) {
    const card = renderPersonCard(person);
    const selection = document.createElement('label');
    selection.className = 'review-person-select';
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.checked = reviewSelectedIds.has(person.id);
    checkbox.disabled = reviewBulkBusy;
    checkbox.addEventListener('change', () => {
      if (checkbox.checked) reviewSelectedIds.add(person.id);
      else reviewSelectedIds.delete(person.id);
      renderReviewSelection();
    });
    const selectionLabel = document.createElement('span');
    selectionLabel.textContent = 'Select';
    selection.append(checkbox, selectionLabel);
    card.appendChild(selection);
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'review-person-action';
    button.textContent = person.qualityReviewedAt ? 'Mark unreviewed' : 'Mark reviewed';
    button.disabled = reviewBulkBusy;
    button.addEventListener('click', async () => {
      if (reviewBulkBusy) return;
      button.disabled = true;
      try {
        await fetchJson(`/api/media/persons/${encodeURIComponent(person.id)}/quality-review`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ reviewed: !person.qualityReviewedAt }),
        });
        window.dispatchEvent(new Event('inbox-reviewed'));
        await refreshReviewUnknownPersons(true);
      } catch (err) {
        showToast(`Could not update quality review: ${err.message}`, 'error');
        button.disabled = false;
      }
    });
    card.appendChild(button);
    reviewUnknownGrid.appendChild(card);
  }
  reviewUnknownLoadMoreBtn.hidden = reviewUnknownOffset >= reviewUnknownTotal;
  renderReviewSelection();
  renderReviewQueueState();
}

function renderReviewSelection() {
  const selected = reviewUnknownPersons.filter((person) => reviewSelectedIds.has(person.id));
  reviewSelectedCount.textContent = `${selected.length} selected`;
  reviewSelectAll.checked = selected.length > 0 && selected.length === reviewUnknownPersons.length;
  reviewSelectAll.indeterminate =
    selected.length > 0 && selected.length < reviewUnknownPersons.length;
  reviewSelectAll.disabled = reviewBulkBusy || reviewUnknownPersons.length === 0;
  reviewMergeTarget.disabled = reviewBulkBusy;
  reviewPersonFilter.disabled = reviewBulkBusy;
  reviewRefreshBtn.disabled = reviewBulkBusy;
  reviewUnknownLoadMoreBtn.disabled = reviewBulkBusy || reviewUnknownOffset >= reviewUnknownTotal;
  reviewBulkMerge.disabled = reviewBulkBusy || selected.length === 0;
  reviewBulkDelete.disabled = reviewBulkBusy || selected.length === 0;
}

async function runReviewBulk(action) {
  if (reviewBulkBusy) return;
  const selected = reviewUnknownPersons.filter((person) => reviewSelectedIds.has(person.id));
  if (!selected.length) return;
  const targetId = action === 'merge' ? mergeNameToId.get(reviewMergeTarget.value.trim()) : null;
  if (action === 'merge' && (!targetId || selected.some((person) => person.id === targetId))) {
    showToast('Choose a different existing person as the merge target.', 'error');
    return;
  }
  if (action === 'merge') {
    if (
      !(await confirmPersonMerge(
        selected.map((person) => person.id),
        targetId,
      ))
    )
      return;
  } else if (!window.confirm(`Delete ${selected.length} selected people? This cannot be undone.`)) {
    return;
  }
  reviewBulkBusy = true;
  renderReviewUnknownPeople();
  let completed = 0;
  try {
    for (const person of selected) {
      if (action === 'merge') {
        await fetchJson(`/api/media/persons/${encodeURIComponent(person.id)}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ mergeInto: targetId }),
        });
      } else {
        await fetchJson(`/api/media/persons/${encodeURIComponent(person.id)}`, {
          method: 'DELETE',
        });
      }
      completed++;
    }
    showToast(`${action === 'merge' ? 'Merged' : 'Deleted'} ${completed} people.`);
  } catch (err) {
    showToast(`${completed} of ${selected.length} completed. ${err.message}`, 'error');
  } finally {
    reviewBulkBusy = false;
    reviewSelectedIds.clear();
    await refreshPersons();
    await refreshUnknownPersons();
    window.dispatchEvent(new Event('inbox-reviewed'));
  }
}

unknownLoadMoreBtn.addEventListener('click', () => refreshUnknownPersons(false));
reviewUnknownLoadMoreBtn.addEventListener('click', () => refreshReviewUnknownPersons(false));
reviewPersonFilter.addEventListener('change', () => refreshReviewUnknownPersons(true));
reviewSelectAll.addEventListener('change', () => {
  for (const person of reviewUnknownPersons) {
    if (reviewSelectAll.checked) reviewSelectedIds.add(person.id);
    else reviewSelectedIds.delete(person.id);
  }
  renderReviewUnknownPeople();
});
reviewBulkMerge.addEventListener('click', () => runReviewBulk('merge'));
reviewBulkDelete.addEventListener('click', () => runReviewBulk('delete'));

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
  duplicateSuggestions = suggestions;
  const visible = suggestions;
  duplicateSuggestionsList.innerHTML = '';
  duplicateSuggestionsSection.hidden = visible.length === 0;
  renderReviewQueueState();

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

function renderReviewQueueState() {
  const total = reviewQueue === 'matches' ? duplicateSuggestions.length : reviewUnknownTotal;
  reviewEmptyState.textContent =
    reviewQueue === 'matches'
      ? 'No possible matches need review. New suggestions appear after indexing.'
      : 'No people match this review filter. Try All unknown people to see the full queue.';
  reviewEmptyState.hidden = total !== 0;
  const actions = document.getElementById('review-empty-actions');
  if (actions)
    actions.hidden = total !== 0 || reviewQueue === 'matches' || reviewPersonFilter.value === 'all';
}

function renderPersons() {
  buildMergeDatalist();
  grid.innerHTML = '';
  grid.setAttribute('aria-busy', 'false');
  emptyState.hidden = persons.length > 0;
  const emptyActions = document.getElementById('people-empty-actions');
  if (emptyActions) emptyActions.hidden = persons.length > 0;
  const clearFilters = document.getElementById('people-clear-filters');
  if (clearFilters)
    clearFilters.hidden = !(
      searchTerm.trim() ||
      hideSinglesCheckbox.checked ||
      favoritesOnlyCheckbox.checked ||
      personsDateFilterSelect.value
    );
  emptyState.textContent =
    personsTotal === 0
      ? searchTerm.trim() ||
        hideSinglesCheckbox.checked ||
        favoritesOnlyCheckbox.checked ||
        personsDateFilterSelect.value
        ? 'No persons match the current filters.'
        : 'No people yet. Add media to your Library to get started.'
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
  // A lone face has nothing to resemble, so its 0% is meaningless — dash it.
  const confidenceValue =
    typeof person.confidence === 'number' && person.count > 1
      ? `${Math.round(person.confidence * 100)}%`
      : '—';
  const faceCountEl = document.createElement('span');
  faceCountEl.textContent = `${person.count} face${person.count === 1 ? '' : 's'}`;
  meta.appendChild(faceCountEl);

  const confidenceEl = document.createElement('span');
  confidenceEl.textContent = `similarity ${confidenceValue}`;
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
    await refreshUnknownPersons();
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
  if (!(await confirmPersonMerge([sourceId], targetId))) {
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
    await refreshUnknownPersons();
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
    await refreshUnknownPersons();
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
    await refreshUnknownPersons();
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

async function uploadMedia() {
  const files = Array.from(mediaUploadInput.files || []);
  if (!files.length) {
    mediaUploadStatus.textContent = 'Choose at least one image or video first.';
    return;
  }

  mediaUploadBtn.disabled = true;
  mediaUploadInput.disabled = true;
  mediaUploadStatus.textContent = `Uploading ${files.length} file${files.length === 1 ? '' : 's'}…`;
  try {
    const body = new FormData();
    for (const file of files) body.append('files', file, file.name);
    const result = await fetchJson('/api/media/upload', { method: 'POST', body });
    const savedMessage = `${result.total} file${result.total === 1 ? '' : 's'} uploaded and saved.`;
    mediaUploadStatus.textContent = `${savedMessage} Queued for face detection.`;
    try {
      const status = await fetchJson('/api/media/index-status');
      if (status.sidecar !== 'ok') {
        mediaUploadStatus.textContent = `${savedMessage} Waiting for the face detection service. Your media is available to browse.`;
      } else if (status.running) {
        mediaUploadStatus.textContent = `${savedMessage} Face detection is running. People will appear as indexing completes.`;
      }
    } catch {
      mediaUploadStatus.textContent = `${savedMessage} Face detection status is unavailable. Your media is available to browse.`;
    }
    mediaUploadInput.value = '';
    pollWhileIndexing();
    await refreshMedia();
    await refreshPersons();
  } catch (err) {
    mediaUploadStatus.textContent = `Upload failed: ${err.message}`;
  } finally {
    mediaUploadBtn.disabled = false;
    mediaUploadInput.disabled = false;
  }
}

async function toggleVaultTrash() {
  const isHidden = vaultTrashList.hidden;
  vaultTrashList.hidden = !isHidden;
  if (!isHidden) return;
  vaultTrashStatus.textContent = 'Loading deleted items…';
  vaultTrashList.textContent = '';
  try {
    const result = await fetchJson('/api/media/vault/items?deleted=true');
    if (!result.items.length) {
      vaultTrashList.textContent = 'No recently deleted uploads.';
    } else {
      for (const item of result.items) {
        const row = document.createElement('li');
        row.className = 'vault-trash-item';
        const label = document.createElement('span');
        label.textContent = `${item.originalName} (${formatBytes(item.size)})`;
        const restore = document.createElement('button');
        restore.type = 'button';
        restore.textContent = 'Restore';
        restore.addEventListener('click', () => restoreVaultItem(item.id, restore));
        row.append(label, restore);
        vaultTrashList.append(row);
      }
    }
    vaultTrashStatus.textContent = '';
  } catch (err) {
    vaultTrashStatus.textContent = `Could not load deleted items: ${err.message}`;
  }
}

async function restoreVaultItem(id, button) {
  button.disabled = true;
  try {
    await fetchJson(`/api/media/vault/items/${encodeURIComponent(id)}/restore`, { method: 'POST' });
    await refreshMedia();
    vaultTrashList.hidden = true;
    vaultTrashStatus.textContent = 'Item restored and queued for indexing.';
  } catch (err) {
    button.disabled = false;
    vaultTrashStatus.textContent = `Could not restore item: ${err.message}`;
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
      'button:not(:disabled), input:not(:disabled), select:not(:disabled), summary, [tabindex]:not([tabindex="-1"])',
    ),
  ].filter((element) => {
    if (element.hidden || element.closest('[hidden]')) return false;
    const disclosure = element.closest('details:not([open])');
    return (
      (!disclosure || disclosure.querySelector('summary') === element) &&
      element.getAttribute('aria-hidden') !== 'true'
    );
  });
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
  document.getElementById('media-upload-input').focus();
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
  await refreshUnknownPersons();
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

let reviewQueue = 'unknown';

function updateReviewWorkspace() {
  const workspace = document.getElementById('review-workspace');
  if (!workspace) return;
  workspace.hidden = !['review', 'inbox'].includes(activeTab);
  document.getElementById('tab-review').dataset.queue = reviewQueue;
  const title = document.getElementById('review-queue-title');
  const description = document.getElementById('review-queue-description');
  if (title) title.textContent = reviewQueue === 'matches' ? 'Possible matches' : 'Unknown people';
  if (description)
    description.textContent =
      reviewQueue === 'matches'
        ? 'Compare possible duplicate people, then merge them or keep them separate.'
        : 'Name people, mark them reviewed, or merge them into someone you know.';
  renderReviewQueueState();
  document.querySelectorAll('[data-review-queue]').forEach((button) => {
    const selected =
      activeTab === 'inbox'
        ? button.dataset.reviewQueue === 'inbox'
        : button.dataset.reviewQueue === reviewQueue;
    button.setAttribute('aria-pressed', String(selected));
  });
}

window.setReviewQueue = (queue) => {
  reviewQueue = queue === 'matches' ? 'matches' : 'unknown';
  return switchTab(queue === 'inbox' ? 'inbox' : 'review');
};

function switchTab(tab) {
  if (tab === 'maintenance') {
    window.location.href = '/maintenance';
    return;
  }
  if (tab === 'following') {
    window.location.href = '/following';
    return;
  }
  if (tab === 'overview') {
    window.location.href = '/overview';
    return;
  }
  if (tab === 'duplicates') {
    window.location.href = '/duplicates';
    return;
  }
  if (['review', 'unknown', 'inbox'].includes(tab)) {
    const queue = tab === 'review' ? reviewQueue : tab;
    window.location.href = `/review?queue=${encodeURIComponent(queue)}`;
    return;
  }
  if (tab === 'vault') {
    window.location.href = '/vault';
    return;
  }
  if (tab === 'favorites') {
    window.location.href = '/favorites';
    return;
  }
  if (tab === 'albums') {
    window.location.href = '/albums';
    return;
  }
  if (tab === 'unknown') {
    reviewQueue = 'unknown';
    tab = 'review';
  }
  activeTab = tab;
  updateReviewWorkspace();
  const isMediaTab = tab === 'photos' || tab === 'vault';
  if (isMediaTab) {
    mediaVaultFilter = tab === 'vault' ? 'vaulted' : 'unvaulted';
    mediaScopeLabel.textContent = tab === 'vault' ? 'Vault · Vaulted' : 'Library · Unvaulted';
    const heading = document.getElementById('library-heading');
    if (heading) heading.textContent = tab === 'vault' ? 'Vault' : 'Library';
    const description = document.getElementById('library-description');
    if (description)
      description.textContent =
        tab === 'vault'
          ? 'Media you have moved out of your main library.'
          : 'Your photos and videos, organized around the people in them.';
    const recovery = document.getElementById('vault-recovery');
    if (recovery) recovery.hidden = tab !== 'vault';
  }
  saveBrowseState();
  // Keep the address bar on the visible tab so refresh, bookmarks and copied
  // links land here. Replaced, not pushed: tab switches aren't page loads.
  window.history?.replaceState?.(null, '', `/?tab=${encodeURIComponent(tab)}`);
  sidebarItems.forEach((item) => {
    const isActive = item.dataset.tab === tab || (tab === 'inbox' && item.dataset.tab === 'review');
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
    content.classList.toggle(
      'active',
      content.id === `tab-${tab}` || (isMediaTab && content.id === 'tab-photos'),
    );
  });
  if (!isMediaTab) updateMediaDateIndicator(); // hides it immediately

  let loader = Promise.resolve();
  if (tab === 'people') {
    loader = Promise.all([refreshPersons(true), loadDuplicateSuggestions()]);
  } else if (tab === 'inbox') {
    loader = loadInbox(true);
  } else if (tab === 'unknown') {
    loader = refreshUnknownPersons(true);
  } else if (tab === 'review') {
    loader = Promise.all([loadDuplicateSuggestions(), refreshUnknownPersons(true)]);
  } else if (isMediaTab) {
    loader = refreshMedia(true);
  } else if (tab === 'favorites') {
    loader = refreshFavMedia(true);
  } else if (tab === 'albums') {
    loader = loadAlbums();
  } else if (tab === 'duplicates') {
    loader = loadDuplicateScanStatus();
  } else if (tab === 'maintenance') {
    loader = loadMaintenanceStatus();
  } else if (tab === 'following') {
    loader = loadFollowingIfNeeded();
  } else if (tab === 'overview') {
    loader = startOverview();
  }
  if (tab !== 'overview' && overviewIsPlaying) stopOverview();
  return Promise.resolve(loader).then(nextTabRenderBoundary);
}

// ── Init ──
(async function init() {
  const params = new URLSearchParams(window.location.search);
  const requestedCollectionId = params.get('collection');
  const reviewTab = params.get('tab');
  if (reviewTab === 'photos' && params.get('addMedia') === '1') {
    params.delete('tab');
    window.location.replace(`/library?${params.toString()}`);
    return;
  }
  if (reviewTab === 'maintenance') {
    params.delete('tab');
    const query = params.toString();
    window.location.replace(`/maintenance${query ? `?${query}` : ''}`);
    return;
  }
  if (reviewTab === 'following') {
    params.delete('tab');
    const query = params.toString();
    window.location.replace(`/following${query ? `?${query}` : ''}`);
    return;
  }
  if (reviewTab === 'overview') {
    params.delete('tab');
    const query = params.toString();
    window.location.replace(`/overview${query ? `?${query}` : ''}`);
    return;
  }
  if (reviewTab === 'duplicates') {
    params.delete('tab');
    const query = params.toString();
    window.location.replace(`/duplicates${query ? `?${query}` : ''}`);
    return;
  }
  if (['review', 'unknown', 'inbox'].includes(reviewTab)) {
    params.delete('tab');
    if (reviewTab === 'unknown' || reviewTab === 'inbox') params.set('queue', reviewTab);
    const query = params.toString();
    window.location.replace(`/review${query ? `?${query}` : ''}`);
    return;
  }
  if (params.get('tab') === 'vault') {
    params.delete('tab');
    const query = params.toString();
    window.location.replace(`/vault${query ? `?${query}` : ''}`);
    return;
  }
  if (params.get('tab') === 'photos' && params.get('addMedia') !== '1') {
    params.delete('tab');
    const query = params.toString();
    window.location.replace(`/library${query ? `?${query}` : ''}`);
    return;
  }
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
  await loadFavorites();
  await refreshPersons();
  await refreshUnknownPersons();
  loadDuplicateSuggestions();
  await refreshMedia();

  // ?tab= lets another page's sidebar link straight into a tab here (e.g.
  // person.html's "Library" link) — People stays the default with no param.
  const requestedTab = params.get('tab') || browseState.activeTab;
  if (
    [
      'people',
      'inbox',
      'unknown',
      'review',
      'photos',
      'vault',
      'albums',
      'favorites',
      'duplicates',
      'maintenance',
      'following',
      'overview',
    ].includes(requestedTab)
  ) {
    await switchTab(requestedTab);
  }
  if (requestedCollectionId) {
    await window.__rollcallSavedCollectionsReady;
    if (savedCollections.some((collection) => collection.id === requestedCollectionId)) {
      savedCollectionSelect.value = requestedCollectionId;
      applySavedCollection();
    }
  }
  if (params.get('addMedia') === '1') {
    openAddMediaDialog();
    params.delete('addMedia');
    const query = params.toString();
    window.history.replaceState(
      null,
      '',
      `${window.location.pathname}${query ? `?${query}` : ''}${window.location.hash}`,
    );
  }

  // ?tag= is the Photos-tab equivalent — lets the command palette (see
  // command-palette.js) link straight into a filtered tag from any page
  // without duplicating its filter-switching logic client-side. Only
  // meaningful alongside ?tab=photos; harmless no-op otherwise since
  // setTagFilter's refresh only affects mediaTagFilter/mediaFiles.
  const requestedTag = params.get('tag');
  if (requestedTag && (activeTab === 'photos' || activeTab === 'vault')) {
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
