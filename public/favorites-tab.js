'use strict';

/* global favPill, favSortSelect, favPersonFilterSelect, favSourceFilterSelect */
/* global favDateFilterSelect, saveBrowseState, renderFavMedia, switchTab */
/* global favSort: writable, favPersonFilter: writable */
/* global favSourceFilter: writable, favDateFilter: writable */
/* exported favSort, favPersonFilter, favSourceFilter, favDateFilter */

// The Photos tab routes its favorites toggle to the dedicated Favorites tab,
// which owns the shared filtering/rendering behavior.
favPill.addEventListener('click', () => switchTab('favorites'));

favSortSelect.addEventListener('change', () => {
    favSort = favSortSelect.value;
    saveBrowseState();
    renderFavMedia();
});
favPersonFilterSelect.addEventListener('change', () => {
    favPersonFilter = favPersonFilterSelect.value || null;
    saveBrowseState();
    renderFavMedia();
});
favSourceFilterSelect.addEventListener('change', () => {
    favSourceFilter = favSourceFilterSelect.value || null;
    saveBrowseState();
    renderFavMedia();
});
favDateFilterSelect.addEventListener('change', () => {
    favDateFilter = favDateFilterSelect.value || null;
    saveBrowseState();
    renderFavMedia();
});
