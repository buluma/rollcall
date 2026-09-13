"use strict";

/* global activeTab, isTypingTarget */
/* global overviewNext, overviewPrev */
/* global pauseOverview, resumeOverview */
/* global overviewFullscreenBtn, overviewPlayerEl */
/* global overviewMuteBtn, overviewShuffleBtn, overviewPlayBtn */
/* global overviewIntervalSelect, overviewPrevBtn, overviewNextBtn */
/* global overviewPersonFilterSelect, overviewTypeFilterSelect */
/* global overviewFavoritesFilterCheckbox */
/* global toggleOverviewFullscreen, toggleOverviewMute, toggleOverviewPlayPause */
/* global toggleOverviewShuffle, updateOverviewFilters, updateOverviewIntervalFromSelect */

document.addEventListener("fullscreenchange", () => {
  const isFull = document.fullscreenElement === overviewPlayerEl;
  overviewFullscreenBtn.setAttribute("aria-pressed", String(isFull));
  overviewFullscreenBtn.setAttribute("aria-label", isFull ? "Exit fullscreen" : "Fullscreen");
  overviewFullscreenBtn.title = isFull ? "Exit fullscreen" : "Fullscreen";
});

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
  // own native Space-activates-click behavior fires before this listener
  // (bubble phase), so without this, Space while focus is sitting on e.g.
  // the just-clicked Shuffle button would both re-trigger that button's own
  // click and toggle play/pause here. Only Space (not the letter aliases,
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
