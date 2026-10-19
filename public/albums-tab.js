'use strict';

/* global albumSearchInput, albumsGrid, albumsEmptyState */
/* global savedCollections: writable */
/* global fetchJson, gridThumbUrl, renderSavedCollections, savedCollectionSelect, applySavedCollection */
/* global setTagFilterTo, switchTab, showToast */
/* exported loadAlbums */

const smartGrid = document.getElementById('smart-albums-grid');
const genericAlbums = document.getElementById('generic-albums');
const genericAlbumsSummary = document.getElementById('generic-albums-summary');
const genericAlbumsGrid = document.getElementById('generic-albums-grid');
const smartEmpty = document.getElementById('smart-albums-empty');
const smartForm = document.getElementById('smart-album-form');
const smartName = document.getElementById('smart-album-name');
const smartStatus = document.getElementById('smart-album-status');
const smartFields = Object.fromEntries(
  ['search', 'tag', 'type', 'coverage', 'date', 'vault', 'sort'].map((key) => [
    key,
    document.getElementById(`smart-album-${key}`),
  ]),
);
let editingAlbumId = null;
let albumSearchDebounce = null;
let albumRequestId = 0;

function closeAlbumForm() {
  smartForm.hidden = true;
  smartForm.reset();
  smartStatus.textContent = '';
  editingAlbumId = null;
}

function editAlbum(collection) {
  editingAlbumId = collection?.id || null;
  smartForm.reset();
  smartName.value = collection?.name || '';
  for (const [key, input] of Object.entries(smartFields)) {
    input.value = collection?.filters?.[key] || input.querySelector('option')?.value || '';
  }
  document.getElementById('smart-album-form-title').textContent = collection
    ? 'Edit smart album'
    : 'New smart album';
  smartStatus.textContent = '';
  smartForm.hidden = false;
  smartName.focus();
}

function albumCriteria(filters) {
  const parts = [];
  if (filters.vault === 'vaulted') parts.push('Vault');
  else if (filters.vault === 'unvaulted') parts.push('Library');
  if (filters.search) parts.push(`Search: ${filters.search}`);
  if (filters.tag) parts.push(filters.tag);
  if (filters.type) parts.push(filters.type === 'image' ? 'Photos' : 'Videos');
  if (filters.coverage) parts.push(filters.coverage.replaceAll('-', ' '));
  if (filters.date) {
    parts.push(
      { today: 'Today', week: 'Last 7 days', month: 'Last 30 days', older: 'Older' }[filters.date],
    );
  }
  return parts.join(' · ') || 'All visible media';
}

function renderSmartAlbum(collection, count) {
  const card = document.createElement('article');
  card.className = 'album-card smart-album-card';
  const title = document.createElement('h3');
  title.textContent = collection.name;
  title.title = collection.name;
  const criteria = document.createElement('p');
  criteria.className = 'smart-album-criteria';
  criteria.textContent = albumCriteria(collection.filters || {});
  const total = document.createElement('p');
  total.className = 'smart-album-count';
  total.textContent =
    count === null ? 'Unlock Vault to see items' : `${count} item${count === 1 ? '' : 's'}`;
  const actions = document.createElement('div');
  actions.className = 'smart-album-card-actions';
  const open = document.createElement('button');
  open.type = 'button';
  open.textContent = 'Open';
  open.addEventListener('click', async () => {
    await switchTab(collection.filters?.vault === 'vaulted' ? 'vault' : 'photos');
    savedCollectionSelect.value = collection.id;
    applySavedCollection();
  });
  const edit = document.createElement('button');
  edit.type = 'button';
  edit.className = 'secondary';
  edit.textContent = 'Edit';
  edit.addEventListener('click', () => editAlbum(collection));
  const remove = document.createElement('button');
  remove.type = 'button';
  remove.className = 'danger';
  remove.textContent = 'Delete';
  remove.addEventListener('click', async () => {
    if (!window.confirm(`Delete smart album “${collection.name}”?`)) return;
    try {
      await fetchJson(`/api/media/collections/${encodeURIComponent(collection.id)}`, {
        method: 'DELETE',
      });
      if (editingAlbumId === collection.id) closeAlbumForm();
      await loadAlbums();
    } catch (err) {
      showToast(`Could not delete album: ${err.message}`, 'error');
    }
  });
  actions.append(open, edit, remove);
  card.append(title, criteria, total, actions);
  smartGrid.appendChild(card);
}

async function loadAlbums() {
  const requestId = ++albumRequestId;
  const term = albumSearchInput.value.trim().toLowerCase();
  const dateOffset = new Date().getTimezoneOffset();
  const [collectionsResult, tagsResult] = await Promise.allSettled([
    fetchJson(`/api/media/collections?withCounts=1&dateOffset=${dateOffset}`),
    fetchJson('/api/media/tags'),
  ]);
  if (requestId !== albumRequestId) return;
  smartGrid.replaceChildren();
  albumsGrid.replaceChildren();
  genericAlbumsGrid.replaceChildren();
  genericAlbums.hidden = true;
  if (collectionsResult.status === 'fulfilled') {
    const data = collectionsResult.value;
    savedCollections = data.collections || [];
    renderSavedCollections();
    const matching = savedCollections.filter((collection) =>
      collection.name.toLowerCase().includes(term),
    );
    for (const collection of matching)
      renderSmartAlbum(collection, data.counts?.[collection.id] ?? null);
    smartEmpty.hidden = matching.length > 0;
    smartEmpty.textContent = term ? 'No matching smart albums.' : 'No smart albums yet.';
  } else {
    smartEmpty.hidden = false;
    smartEmpty.textContent = `Could not load smart albums: ${collectionsResult.reason.message}`;
  }
  if (tagsResult.status !== 'fulfilled') {
    albumsEmptyState.hidden = false;
    albumsEmptyState.textContent = `Could not load hashtags: ${tagsResult.reason.message}`;
    return;
  }
  const tags = (tagsResult.value.tags || []).filter((item) =>
    item.tag.toLowerCase().includes(term),
  );
  albumsEmptyState.hidden = tags.length > 0;
  albumsEmptyState.textContent = term ? 'No matching hashtags.' : 'No hashtag albums yet.';
  // Generic tags (#fyp, #viral, …; see lib/hashtags.js) say nothing about
  // the media, so they go in a collapsed group below the real albums.
  const generic = tags.filter((item) => item.generic);
  for (const item of tags) {
    (item.generic ? genericAlbumsGrid : albumsGrid).appendChild(renderTagAlbum(item));
  }
  genericAlbums.hidden = generic.length === 0;
  // A search that only matches generic tags shouldn't look empty.
  if (term) genericAlbums.open = true;
  genericAlbumsSummary.textContent = `Generic tags (${generic.length})`;
}

function renderTagAlbum({ tag, count, coverUrl }) {
  const card = document.createElement('button');
  card.type = 'button';
  card.className = 'album-card';
  card.title = tag;
  if (coverUrl) {
    const cover = document.createElement('img');
    cover.className = 'album-cover';
    cover.src = gridThumbUrl(coverUrl);
    cover.alt = '';
    cover.loading = 'lazy';
    card.appendChild(cover);
  }
  const title = document.createElement('h3');
  title.textContent = tag;
  const total = document.createElement('p');
  total.textContent = `${count} item${count === 1 ? '' : 's'}`;
  card.append(title, total);
  card.addEventListener('click', () => {
    switchTab('photos');
    setTagFilterTo(tag);
  });
  return card;
}

document.getElementById('smart-album-new').addEventListener('click', () => editAlbum(null));
document.getElementById('smart-album-cancel').addEventListener('click', closeAlbumForm);
smartForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const filters = Object.fromEntries(
    Object.entries(smartFields).map(([key, input]) => [key, input.value || null]),
  );
  const tag = filters.tag?.trim();
  filters.tag = tag ? (tag.startsWith('#') ? tag : `#${tag}`) : null;
  const id = editingAlbumId;
  const save = document.getElementById('smart-album-save');
  save.disabled = true;
  smartStatus.textContent = 'Saving…';
  try {
    await fetchJson(
      id ? `/api/media/collections/${encodeURIComponent(id)}` : '/api/media/collections',
      {
        method: id ? 'PUT' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: smartName.value.trim(), filters }),
      },
    );
    closeAlbumForm();
    await loadAlbums();
  } catch (err) {
    smartStatus.textContent = `Could not save album: ${err.message}`;
  } finally {
    save.disabled = false;
  }
});
albumSearchInput.addEventListener('input', () => {
  clearTimeout(albumSearchDebounce);
  albumSearchDebounce = setTimeout(loadAlbums, 300);
});
