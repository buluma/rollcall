'use strict';

/* global activeTab, isTypingTarget, favoriteUrls, saveBrowseState, fetchJson */
/* global renderMediaCardMeta, gridThumbUrl */
/* global overviewFullscreenBtn, overviewPlayerEl */
/* global overviewMuteBtn, overviewShuffleBtn, overviewPlayBtn */
/* global overviewIntervalSelect, overviewPrevBtn, overviewNextBtn */
/* global overviewPersonFilterSelect, overviewTypeFilterSelect */
/* global overviewFavoritesFilterCheckbox */
/* global overviewVideo, overviewImage, overviewCaption, overviewCounter */
/* global overviewEmptyState */
/* global overviewPersonFilter: writable, overviewTypeFilter: writable */
/* global overviewFavoritesOnly: writable */
/* global OVERVIEW_INTERVAL_OPTIONS_MS, OVERVIEW_DEFAULT_IMAGE_DURATION */
/* global OVERVIEW_MAX_VIDEO_DURATION, OVERVIEW_MEDIA_PAGE_SIZE */
/* exported startOverview, stopOverview */
/* exported overviewIsPlaying */
const OVERVIEW_STORAGE_KEY = 'overview-muted';
const OVERVIEW_SHUFFLE_STORAGE_KEY = 'overview-shuffled';
const OVERVIEW_INTERVAL_STORAGE_KEY = 'overview-interval-ms';

// overviewIsPlaying is exported for switchTab() (app.js) to read when
// deciding whether to stopOverview() on tab-away — everything else here is
// this tab's own private state.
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
// overviewMediaList is the list actually being played — sequential (server
// order) normally, or a shuffled permutation of overviewBaseList when
// overviewIsShuffled is on. Keeping a separate overviewBaseList lets
// toggling shuffle off restore true chronological order rather than
// whatever order the last shuffle left things in.

function loadOverviewMutePreference() {
  try {
    const stored = localStorage.getItem(OVERVIEW_STORAGE_KEY);
    overviewIsMuted = stored === null ? true : stored === 'true';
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
    overviewIsShuffled = localStorage.getItem(OVERVIEW_SHUFFLE_STORAGE_KEY) === 'true';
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

function shuffleArray(arr) {
  const out = arr.slice();
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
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

// ── Wiring ──

document.addEventListener('fullscreenchange', () => {
  const isFull = document.fullscreenElement === overviewPlayerEl;
  overviewFullscreenBtn.setAttribute('aria-pressed', String(isFull));
  overviewFullscreenBtn.setAttribute('aria-label', isFull ? 'Exit fullscreen' : 'Fullscreen');
  overviewFullscreenBtn.title = isFull ? 'Exit fullscreen' : 'Fullscreen';
});

document.addEventListener('visibilitychange', () => {
  if (activeTab !== 'overview') return;
  if (document.hidden) {
    pauseOverview();
  } else {
    resumeOverview();
  }
});

overviewMuteBtn.addEventListener('click', toggleOverviewMute);
overviewShuffleBtn.addEventListener('click', toggleOverviewShuffle);
overviewPlayBtn.addEventListener('click', toggleOverviewPlayPause);
overviewFullscreenBtn.addEventListener('click', toggleOverviewFullscreen);
overviewIntervalSelect.addEventListener('change', updateOverviewIntervalFromSelect);
overviewPrevBtn.addEventListener('click', overviewPrev);
overviewNextBtn.addEventListener('click', overviewNext);
overviewPersonFilterSelect.addEventListener('change', updateOverviewFilters);
overviewTypeFilterSelect.addEventListener('change', updateOverviewFilters);
overviewFavoritesFilterCheckbox.addEventListener('change', updateOverviewFilters);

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
document.addEventListener('keydown', (e) => {
  if (activeTab !== 'overview' || isTypingTarget(document.activeElement)) return;
  // Same reasoning as lightbox.js's onModalButton check: a focused button's
  // own native Space-activates-click behavior fires before this listener
  // (bubble phase), so without this, Space while focus is sitting on e.g.
  // the just-clicked Shuffle button would both re-trigger that button's own
  // click and toggle play/pause here. Only Space (not the letter aliases,
  // which have no native per-button activation semantics) needs the guard.
  if (e.key === ' ' && OVERVIEW_CONTROL_BTNS.includes(document.activeElement)) return;
  if (e.key === 'ArrowLeft' || e.key === 'p') {
    overviewPrev();
  } else if (e.key === 'ArrowRight' || e.key === 'n') {
    overviewNext();
  } else if (e.key === ' ' || e.key === 'k') {
    e.preventDefault(); // Space would otherwise also activate a focused button
    toggleOverviewPlayPause();
  } else if (e.key === 'm') {
    toggleOverviewMute();
  } else if (e.key === 's') {
    toggleOverviewShuffle();
  }
});
