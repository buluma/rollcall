'use strict';

/* global activeTab, isTypingTarget */
/* global overviewNext, overviewPrev */
/* global pauseOverview, resumeOverview */
/* global overviewFullscreenBtn, overviewPlayerEl */
/* global overviewMuteBtn, overviewShuffleBtn, overviewPlayBtn */
/* global overviewIntervalSelect, overviewPrevBtn, overviewNextBtn */
/* global overviewPersonFilterSelect, overviewTypeFilterSelect */
/* global overviewFavoritesFilterCheckbox */
/* global overviewImageDuration: writable, overviewIsMuted: writable */
/* global overviewIsShuffled: writable */
/* global OVERVIEW_INTERVAL_OPTIONS_MS */
/* global OVERVIEW_DEFAULT_IMAGE_DURATION */
const OVERVIEW_STORAGE_KEY = 'overview-muted';
const OVERVIEW_SHUFFLE_STORAGE_KEY = 'overview-shuffled';
const OVERVIEW_INTERVAL_STORAGE_KEY = 'overview-interval-ms';
/* global toggleOverviewFullscreen, toggleOverviewMute, toggleOverviewPlayPause */
/* global toggleOverviewShuffle, updateOverviewFilters, updateOverviewIntervalFromSelect */
/* exported loadOverviewMutePreference, saveOverviewMutePreference */
/* exported loadOverviewShufflePreference, saveOverviewShufflePreference */
/* exported loadOverviewIntervalPreference, saveOverviewIntervalPreference */
/* exported shuffleArray */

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
