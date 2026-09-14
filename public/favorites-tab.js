'use strict';

/* global favPill, favSortSelect, favPersonFilterSelect, favSourceFilterSelect */
/* global favDateFilterSelect, saveBrowseState, switchTab */
/* global fetchJson, renderGridSkeleton, favoriteMediaFiles: writable */
/* global favMediaRequestId: writable, favVisibleFiles: writable */
/* global favMediaGrid, favEmptyState, favTypeFilterEl, favTypeFilter: writable */
/* global favSort: writable, favPersonFilter: writable */
/* global favSourceFilter: writable, favDateFilter: writable */
/* global buildMediaCard, openLightbox, lightboxFavoriteOptions, deleteMediaFile */
/* global favoriteUrls, toggleFav, photoSearchInput, mediaTagFilter: writable */
/* exported favSort, favPersonFilter, favSourceFilter, favDateFilter, favTypeFilter */
/* exported refreshFavMedia, renderFavTypeFilterBar, getVisibleFavMedia */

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

async function refreshFavMedia(reset = true) {
    const requestId = ++favMediaRequestId;
    if (!reset) return;
    if (favoriteMediaFiles.length === 0) renderGridSkeleton(favMediaGrid, 10);
    try {
        const data = await fetchJson('/api/media/favorites/media');
        if (requestId !== favMediaRequestId) return;
        favoriteMediaFiles = data.media || [];
        renderFavTypeFilterBar();
        renderFavSourceFilterOptions();
        renderFavMedia();
    } catch (err) {
        if (requestId !== favMediaRequestId) return;
        favMediaGrid.innerHTML = '';
        favMediaGrid.setAttribute('aria-busy', 'false');
        favEmptyState.hidden = false;
        favEmptyState.textContent = `Could not load favorites: ${err.message}`;
    }
}

// One person label per file — the same fallback chain wherever a file
// needs to be grouped, filtered, or sorted "by person": handle first
// (stable, TikTok-unique), then the free-text author name, then a shared
// bucket for files with no author metadata at all (manually-added media).
function renderFavPersonFilterOptions() {
    const labels = Array.from(new Set(favoriteMediaFiles.map(favPersonLabel))).sort((a, b) =>
        a.localeCompare(b),
    );
    const current = favPersonFilter || favPersonFilterSelect.value;
    favPersonFilterSelect.innerHTML = '';
    const allOpt = document.createElement('option');
    allOpt.value = '';
    allOpt.textContent = 'All people';
    favPersonFilterSelect.appendChild(allOpt);
    for (const label of labels) {
        const opt = document.createElement('option');
        opt.value = label;
        opt.textContent = label;
        favPersonFilterSelect.appendChild(opt);
    }
    // Preserve the selection across a refetch unless it no longer exists in
    // this favorites set (e.g. that person's last favorite got unfavorited).
    favPersonFilterSelect.value = labels.includes(current) ? current : '';
    favPersonFilter = favPersonFilterSelect.value || null;
}

function renderFavSourceFilterOptions() {
    const labels = Array.from(new Set(favoriteMediaFiles.map(favSourceLabel))).sort((a, b) =>
        a.localeCompare(b),
    );
    const current = favSourceFilter || favSourceFilterSelect.value;
    favSourceFilterSelect.innerHTML = '';
    const allOpt = document.createElement('option');
    allOpt.value = '';
    allOpt.textContent = 'All sources';
    favSourceFilterSelect.appendChild(allOpt);
    for (const label of labels) {
        const opt = document.createElement('option');
        opt.value = label;
        opt.textContent = label;
        favSourceFilterSelect.appendChild(opt);
    }
    favSourceFilterSelect.value = labels.includes(current) ? current : '';
    favSourceFilter = favSourceFilterSelect.value || null;
}

function renderFavMedia() {
    renderFavPersonFilterOptions();
    favVisibleFiles = getVisibleFavMedia();
    favMediaGrid.innerHTML = '';
    favMediaGrid.setAttribute('aria-busy', 'false');
    favEmptyState.hidden = favVisibleFiles.length > 0;
    favEmptyState.textContent = favoriteMediaFiles.length
        ? 'No favorites match the selected filters.'
        : 'No favorites yet — click the star on any media card.';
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
            photoSearchInput.value = '';
            if (mediaTagFilter !== tag) mediaTagFilter = tag;
            switchTab('photos');
        },
    });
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
