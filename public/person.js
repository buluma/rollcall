'use strict';

const titleEl = document.getElementById('person-title');
const metaEl = document.getElementById('person-meta');
const errorEl = document.getElementById('person-error');
const tagFilterEl = document.getElementById('person-tag-filter');
const gridEl = document.getElementById('person-media-grid');
const emptyStateEl = document.getElementById('person-empty-state');

// Holds whatever this page just loaded, so click handlers built at render
// time can pass the right (list, index) to openLightbox() without a second
// fetch or a stale closure over an earlier person. Unfiltered — a clicked
// hashtag chip only narrows what renderGrid() draws (see tagFilter below),
// the lightbox still browses this full list regardless.
let currentFiles = [];

// Set by clicking a hashtag chip (renderMediaCardMeta's onTagClick).
let tagFilter = null;

function visibleFiles() {
    if (!tagFilter) return currentFiles;
    // extractHashtags() (not a plain description.includes(tagFilter)) so a
    // filter on "#cat" matches only that exact tag, not "#cats"/"#category".
    return currentFiles.filter((file) => extractHashtags(file.description).includes(tagFilter));
}

function setTagFilter(tag) {
    tagFilter = tag;
    renderGrid();
}

function renderTagFilterBar() {
    tagFilterEl.innerHTML = '';
    tagFilterEl.hidden = !tagFilter;
    if (!tagFilter) return;

    const label = document.createElement('span');
    label.textContent = `Filtering by ${tagFilter}`;
    tagFilterEl.appendChild(label);

    const clearBtn = document.createElement('button');
    clearBtn.type = 'button';
    clearBtn.textContent = 'Clear';
    clearBtn.onclick = () => setTagFilter(null);
    tagFilterEl.appendChild(clearBtn);
}

function renderGrid() {
    gridEl.innerHTML = '';
    const files = visibleFiles();
    emptyStateEl.hidden = files.length > 0;
    emptyStateEl.textContent = tagFilter
        ? `No media matches ${tagFilter}.`
        : 'No media found for this person.';
    for (const file of files) {
        gridEl.appendChild(renderMediaCard(file));
    }
    renderTagFilterBar();
}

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
        video.playsInline = true; // otherwise iOS Safari hijacks hover-play into fullscreen
        if (file.coverUrl) video.poster = file.coverUrl;
        wireHoverPlay(video);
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

    card.appendChild(renderMediaCardMeta(file, setTagFilter));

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

        // person.name is free-text (renamed via the UI, could be anything)
        // — link to TikTok only when one of this person's own files carries
        // a real author handle, same source the per-card links use.
        const handle = (person.files || []).find((f) => f.author?.handle)?.author?.handle;
        if (handle) {
            const link = document.createElement('a');
            link.href = `https://www.tiktok.com/${handle.startsWith('@') ? handle : `@${handle}`}`;
            link.target = '_blank';
            link.rel = 'noopener noreferrer';
            link.textContent = person.name || person.id;
            titleEl.replaceChildren(link);
        } else {
            titleEl.textContent = person.name || person.id;
        }
        const confidence = typeof person.confidence === 'number'
            ? `${Math.round(person.confidence * 100)}%`
            : '—';
        metaEl.textContent =
            `${person.count} face${person.count === 1 ? '' : 's'} · confidence ${confidence} · ` +
            `${person.files.length} media file${person.files.length === 1 ? '' : 's'}`;

        currentFiles = person.files || [];
        tagFilter = null; // a reload (e.g. after a delete) drops any active filter
        renderGrid();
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
