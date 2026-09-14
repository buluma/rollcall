'use strict';

/* global favPill, favSortSelect, favPersonFilterSelect, favSourceFilterSelect */
/* global favDateFilterSelect, saveBrowseState, renderFavMedia, switchTab */
/* global favoriteMediaFiles, favTypeFilterEl, favTypeFilter: writable */
/* global favSort: writable, favPersonFilter: writable */
/* global favSourceFilter: writable, favDateFilter: writable */
/* exported favSort, favPersonFilter, favSourceFilter, favDateFilter, favTypeFilter */
/* exported renderFavTypeFilterBar, getVisibleFavMedia */

function favPersonLabel(file) {
    return file.author?.handle || file.author?.name || 'Unknown';
}

function favSourceLabel(file) {
    if (!file.sourceUrl) return 'Local media';
    const match = String(file.sourceUrl).match(/^https?:\/\/([^/]+)/i);
    return match ? match[1].replace(/^www\./, '') : 'Other source';
}

function favoriteMatchesDate(file) {
    if (!favDateFilter) return true;
    const timestamp = Number(file.createdAt || 0) * 1000;
    const age = Date.now() - timestamp;
    const day = 24 * 60 * 60 * 1000;
    if (favDateFilter === 'today') {
        const start = new Date();
        start.setHours(0, 0, 0, 0);
        return timestamp >= start.getTime();
    }
    if (favDateFilter === 'week') return age >= 0 && age <= 7 * day;
    if (favDateFilter === 'month') return age >= 0 && age <= 30 * day;
    return age > 30 * day;
}

function renderFavTypeFilterBar() {
    const options = [
        { value: null, label: 'All' },
        { value: 'image', label: 'Photos' },
        { value: 'video', label: 'Videos' },
    ];
    favTypeFilterEl.innerHTML = '';
    for (const { value, label } of options) {
        const chip = document.createElement('button');
        chip.type = 'button';
        const isActive = value === favTypeFilter;
        chip.className = 'tag-chip' + (isActive ? ' active' : '');
        chip.setAttribute('aria-pressed', String(isActive));
        chip.textContent = label;
        chip.addEventListener('click', () => {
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
    if (favPersonFilter) list = list.filter((f) => favPersonLabel(f) === favPersonFilter);
    if (favSourceFilter) list = list.filter((f) => favSourceLabel(f) === favSourceFilter);
    list = list.filter(favoriteMatchesDate).slice();
    if (favSort === 'date-asc') list.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    else if (favSort === 'person')
        list.sort((a, b) => favPersonLabel(a).localeCompare(favPersonLabel(b)));
    else list.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    return list;
}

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
