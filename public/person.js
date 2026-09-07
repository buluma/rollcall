'use strict';

const titleEl = document.getElementById('person-title');
const metaEl = document.getElementById('person-meta');
const errorEl = document.getElementById('person-error');
const gridEl = document.getElementById('person-media-grid');
const emptyStateEl = document.getElementById('person-empty-state');

function renderMediaCard(file) {
    const card = document.createElement('div');
    card.className = 'media-card';

    if (file.type === 'video') {
        const video = document.createElement('video');
        video.src = file.url;
        video.controls = true;
        video.preload = 'metadata';
        card.appendChild(video);
    } else {
        const img = document.createElement('img');
        img.src = file.url;
        img.alt = file.url;
        img.loading = 'lazy';
        card.appendChild(img);
    }

    const name = document.createElement('div');
    name.className = 'media-name';
    name.textContent = decodeURIComponent(file.url.split('/').pop() || file.url);
    card.appendChild(name);

    return card;
}

(async function init() {
    resyncStoredToken();

    const id = new URLSearchParams(window.location.search).get('id');
    if (!id) {
        titleEl.textContent = 'No person specified';
        errorEl.hidden = false;
        errorEl.textContent = 'This page needs a ?id= in the URL — go back and click a person’s photo.';
        return;
    }

    try {
        const person = await fetchJson(`/api/media/persons/${encodeURIComponent(id)}`);
        document.title = `${person.name || person.id} — face-people-indexer`;
        titleEl.textContent = person.name || person.id;
        const confidence = typeof person.confidence === 'number'
            ? `${Math.round(person.confidence * 100)}%`
            : '—';
        metaEl.textContent =
            `${person.count} face${person.count === 1 ? '' : 's'} · confidence ${confidence} · ` +
            `${person.files.length} media file${person.files.length === 1 ? '' : 's'}`;

        emptyStateEl.hidden = person.files.length > 0;
        for (const file of person.files) {
            gridEl.appendChild(renderMediaCard(file));
        }
    } catch (err) {
        titleEl.textContent = 'Could not load person';
        errorEl.hidden = false;
        errorEl.textContent = err.message;
    }
})();
