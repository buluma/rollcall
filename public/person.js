'use strict';

const titleEl = document.getElementById('person-title');
const metaEl = document.getElementById('person-meta');
const errorEl = document.getElementById('person-error');
const gridEl = document.getElementById('person-media-grid');
const emptyStateEl = document.getElementById('person-empty-state');

// Holds whatever this page just loaded, so click handlers built at render
// time can pass the right (list, index) to openLightbox() without a second
// fetch or a stale closure over an earlier person.
let currentFiles = [];

function renderMediaCard(file) {
    const card = document.createElement('div');
    card.className = 'media-card';

    const thumb = document.createElement('div');
    thumb.className = file.type === 'video' ? 'media-thumb is-video' : 'media-thumb';
    thumb.tabIndex = 0;
    thumb.setAttribute('role', 'button');
    thumb.setAttribute(
        'aria-label',
        `Open ${file.type === 'video' ? 'video' : 'image'} ${decodeURIComponent(file.url.split('/').pop() || file.url)}`,
    );
    const openThisFile = () => {
        const clickedIndex = currentFiles.indexOf(file);
        openLightbox(currentFiles, clickedIndex >= 0 ? clickedIndex : 0);
    };

    if (file.type === 'video') {
        const video = document.createElement('video');
        video.src = file.url;
        video.preload = 'metadata';
        video.muted = true;
        if (file.coverUrl) video.poster = file.coverUrl;
        thumb.appendChild(video);
    } else {
        const img = document.createElement('img');
        img.src = file.url;
        img.alt = file.url;
        img.loading = 'lazy';
        thumb.appendChild(img);
    }
    thumb.addEventListener('click', openThisFile);
    thumb.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            openThisFile();
        }
    });
    card.appendChild(thumb);

    const deleteBtn = document.createElement('button');
    deleteBtn.className = 'danger media-delete-btn';
    deleteBtn.textContent = 'Delete';
    deleteBtn.title = 'Delete this file';
    deleteBtn.onclick = () => deleteMediaFile(file);
    card.appendChild(deleteBtn);

    card.appendChild(renderMediaCardMeta(file));

    return card;
}

// Deleting the last file for this person means the person itself is gone
// too (faceIndexer.deleteMediaFile drops a person with zero faces left) —
// reload from the server rather than just splicing the card out, so the
// page's title/meta/grid all stay consistent with what's actually left.
async function deleteMediaFile(file) {
    const label = decodeURIComponent(file.url.split('/').pop() || file.url);
    if (!confirm(`Delete "${label}"? This removes the file from disk and cannot be undone.`)) return;
    try {
        await fetchJson('/api/media/media', {
            method: 'DELETE',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ url: file.url }),
        });
        await loadPerson();
    } catch (err) {
        alert(`Delete failed: ${err.message}`);
    }
}

async function loadPerson() {
    const id = new URLSearchParams(window.location.search).get('id');
    if (!id) {
        titleEl.textContent = 'No person specified';
        errorEl.hidden = false;
        errorEl.textContent = 'This page needs a ?id= in the URL — go back and click a person’s photo.';
        return;
    }

    errorEl.hidden = true;
    gridEl.innerHTML = '';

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

        currentFiles = person.files || [];
        emptyStateEl.hidden = currentFiles.length > 0;
        for (const file of currentFiles) {
            gridEl.appendChild(renderMediaCard(file));
        }
    } catch (err) {
        // Also the expected path once the last file for this person gets
        // deleted — the person itself is gone (404), not a real failure.
        titleEl.textContent = 'Could not load person';
        errorEl.hidden = false;
        errorEl.textContent = err.message;
    }
}

resyncStoredToken();
loadPerson();
