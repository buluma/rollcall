'use strict';

/* global albumSearchInput, albumsGrid, albumsEmptyState */
/* global fetchJson, setTagFilterTo, switchTab */
/* exported loadAlbums */

// Hashtags are the per-file metadata already aggregated server-side with
// counts, giving the Albums tab meaningful recurring people/topics.
let albumSearchDebounce = null;

async function loadAlbums() {
    const term = albumSearchInput.value.trim().toLowerCase();
    albumsGrid.innerHTML = '';
    albumsEmptyState.hidden = true;
    let tags = [];
    try {
        const data = await fetchJson('/api/media/tags');
        tags = data.tags || [];
    } catch (err) {
        albumsEmptyState.hidden = false;
        albumsEmptyState.textContent = `Could not load albums: ${err.message}`;
        return;
    }
    if (term) tags = tags.filter((t) => t.tag.toLowerCase().includes(term));
    if (!tags.length) {
        albumsEmptyState.hidden = false;
        albumsEmptyState.textContent = 'No albums to display yet.';
        return;
    }
    for (const { tag, count } of tags) {
        const card = document.createElement('div');
        card.className = 'album-card';
        card.title = tag;
        card.innerHTML = `<h3>${tag}</h3><p>${count} item${count === 1 ? '' : 's'}</p>`;
        card.addEventListener('click', () => {
            switchTab('photos');
            setTagFilterTo(tag);
        });
        albumsGrid.appendChild(card);
    }
}

albumSearchInput.addEventListener('input', () => {
    clearTimeout(albumSearchDebounce);
    albumSearchDebounce = setTimeout(loadAlbums, 300);
});
