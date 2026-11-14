'use strict';

/* global albumSearchInput, albumsGrid, albumsEmptyState */
/* global savedCollections: writable */
/* global fetchJson, gridThumbUrl, renderSavedCollections, savedCollectionSelect, applySavedCollection */
/* global setTagFilterTo, switchTab, showToast */
/* exported loadAlbums */

const smartGrid = document.getElementById('smart-albums-grid');
const albumMore = document.getElementById('albums-more');
const genericMore = document.getElementById('generic-albums-more');
const smartMore = document.getElementById('smart-albums-more');
const ALBUM_PAGE_SIZE = 10;
let mainItems = [],
  genericItems = [],
  smartItems = [],
  smartCounts = {};
let mainShown = 0,
  genericShown = 0,
  smartShown = 0;

const genericAlbums = document.getElementById('generic-albums');
const genericAlbumsSummary = document.getElementById('generic-albums-summary');
const genericAlbumsGrid = document.getElementById('generic-albums-grid');
const smartEmpty = document.getElementById('smart-albums-empty');
const smartEmptyMessage = document.getElementById('smart-albums-empty-message');
const emptyCreate = document.getElementById('smart-album-empty-new');
const albumSort = document.getElementById('album-sort');
const albumResultCount = document.getElementById('album-result-count');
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
let albumResults = null;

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
  open.className = 'smart-album-open';
  open.setAttribute('aria-label', `Open ${collection.name}`);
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
  open.append(title, criteria, total);
  actions.append(edit, remove);
  card.append(open, actions);
  smartGrid.appendChild(card);
}

async function loadAlbums() {
  const requestId = ++albumRequestId;
  const dateOffset = new Date().getTimezoneOffset();
  const [collectionsResult, tagsResult] = await Promise.allSettled([
    fetchJson(`/api/media/collections?withCounts=1&dateOffset=${dateOffset}`),
    fetchJson('/api/media/tags'),
  ]);
  if (requestId !== albumRequestId) return;
  albumResults = [collectionsResult, tagsResult];
  renderAlbums();
}

function renderAlbums() {
  if (!albumResults) return;
  const [collectionsResult, tagsResult] = albumResults;
  const term = albumSearchInput.value.trim().toLowerCase();
  smartGrid.replaceChildren();
  albumsGrid.replaceChildren();
  smartItems = [];
  mainItems = [];
  genericItems = [];
  smartShown = 0;
  mainShown = 0;
  genericShown = 0;
  smartMore.hidden = true;
  albumMore.hidden = true;
  genericMore.hidden = true;
  genericAlbumsGrid.replaceChildren();
  genericAlbums.hidden = true;
  if (collectionsResult.status === 'fulfilled') {
    const data = collectionsResult.value;
    savedCollections = data.collections || [];
    renderSavedCollections();
    const matching = savedCollections.filter((collection) =>
      collection.name.toLowerCase().includes(term),
    );
    matching.sort((a, b) => {
      if (albumSort.value === 'name') return a.name.localeCompare(b.name);
      if (albumSort.value === 'recent')
        return (
          (data.recentOrders?.[a.id] ?? Infinity) - (data.recentOrders?.[b.id] ?? Infinity) ||
          a.name.localeCompare(b.name)
        );
      return (
        (data.counts?.[b.id] ?? -1) - (data.counts?.[a.id] ?? -1) || a.name.localeCompare(b.name)
      );
    });
    smartItems = matching;
    smartCounts = data.counts || {};
    showMoreSmartAlbums();
    smartEmpty.hidden = matching.length > 0;
    smartEmptyMessage.textContent = term ? 'No matching smart albums.' : 'No smart albums yet.';
    emptyCreate.hidden = Boolean(term);
    document.getElementById('smart-albums-empty-description').hidden = Boolean(term);
  } else {
    smartEmpty.hidden = false;
    smartEmptyMessage.textContent = `Could not load smart albums: ${collectionsResult.reason.message}`;
    emptyCreate.hidden = true;
    document.getElementById('smart-albums-empty-description').hidden = true;
  }
  if (tagsResult.status !== 'fulfilled') {
    albumResultCount.textContent = '';
    albumsEmptyState.hidden = false;
    albumsEmptyState.textContent = `Could not load hashtags: ${tagsResult.reason.message}`;
    return;
  }
  const tags = (tagsResult.value.tags || []).filter((item) =>
    item.tag.toLowerCase().includes(term),
  );
  tags.sort((a, b) =>
    albumSort.value === 'name'
      ? a.tag.localeCompare(b.tag)
      : albumSort.value === 'recent'
        ? (a.recentOrder ?? Infinity) - (b.recentOrder ?? Infinity) || a.tag.localeCompare(b.tag)
        : b.count - a.count || a.tag.localeCompare(b.tag),
  );
  albumResultCount.textContent = `${tags.length} hashtag album${tags.length === 1 ? '' : 's'}`;
  albumsEmptyState.hidden = tags.length > 0;
  albumsEmptyState.textContent = term ? 'No matching hashtags.' : 'No hashtag albums yet.';
  // Generic tags (#fyp, #viral, …; see lib/hashtags.js) say nothing about
  // the media, so they go in a collapsed group below the real albums.
  genericItems = tags.filter((item) => item.generic);
  mainItems = tags.filter((item) => !item.generic);
  showMoreHashtagAlbums(false);
  if (genericAlbums.open || term) showMoreHashtagAlbums(true);
  genericAlbums.hidden = genericItems.length === 0;
  // A search that only matches generic tags shouldn't look empty.
  if (term) genericAlbums.open = true;
  genericAlbumsSummary.textContent = `Generic tags (${genericItems.length})`;
}

function showMoreSmartAlbums() {
  const end = Math.min(smartShown + ALBUM_PAGE_SIZE, smartItems.length);
  for (; smartShown < end; smartShown++)
    renderSmartAlbum(smartItems[smartShown], smartCounts[smartItems[smartShown].id] ?? null);
  smartMore.hidden = smartShown >= smartItems.length;
}
function showMoreHashtagAlbums(generic) {
  const items = generic ? genericItems : mainItems;
  const grid = generic ? genericAlbumsGrid : albumsGrid;
  const start = generic ? genericShown : mainShown;
  const end = Math.min(start + ALBUM_PAGE_SIZE, items.length);
  for (let i = start; i < end; i++) grid.appendChild(renderTagAlbum(items[i]));
  if (generic) {
    genericShown = end;
    genericMore.hidden = end >= items.length;
  } else {
    mainShown = end;
    albumMore.hidden = end >= items.length;
  }
}
smartMore.addEventListener('click', showMoreSmartAlbums);
albumMore.addEventListener('click', () => showMoreHashtagAlbums(false));
genericMore.addEventListener('click', () => showMoreHashtagAlbums(true));
genericAlbums.addEventListener('toggle', () => {
  if (genericAlbums.open && genericShown === 0) showMoreHashtagAlbums(true);
});

// Return a focal position only when every detected face and its margin fits.
function albumCoverPosition(faces, size) {
  if (
    !size ||
    !Number.isFinite(size.width) ||
    !Number.isFinite(size.height) ||
    size.width <= 0 ||
    size.height <= 0 ||
    !faces.length ||
    faces.some((f) => ![f.x, f.y, f.w, f.h].every(Number.isFinite) || f.w <= 0 || f.h <= 0)
  )
    return null;
  const left = Math.min(...faces.map((f) => f.x));
  const right = Math.max(...faces.map((f) => f.x + f.w));
  const top = Math.min(...faces.map((f) => f.y));
  const bottom = Math.max(...faces.map((f) => f.y + f.h));
  const { width, height } = size;
  if (left < 0 || top < 0 || right > width || bottom > height) return null;
  const cropWidth = Math.min(width, height * 2);
  const cropHeight = Math.min(height, width / 2);
  const marginX = (right - left) * 0.15;
  const marginTop = (bottom - top) * 0.35;
  const marginBottom = (bottom - top) * 0.15;
  if (
    right - left + 2 * marginX > cropWidth ||
    bottom - top + marginTop + marginBottom > cropHeight
  )
    return null;
  const clamp = (v, min, max) => Math.max(min, Math.min(max, v));
  const cropX = clamp((left + right - cropWidth) / 2, 0, width - cropWidth);
  const cropY = clamp((top + bottom - cropHeight) / 2 - marginTop / 2, 0, height - cropHeight);
  if (
    left - marginX < cropX ||
    right + marginX > cropX + cropWidth ||
    top - marginTop < cropY ||
    bottom + marginBottom > cropY + cropHeight
  )
    return null;
  return `${width === cropWidth ? 50 : (cropX / (width - cropWidth)) * 100}% ${height === cropHeight ? 50 : (cropY / (height - cropHeight)) * 100}%`;
}

function renderTagAlbum({ tag, count, coverUrl, coverFaces, coverSize, coverFrame }) {
  const wrapper = document.createElement('div');
  wrapper.className = 'tag-album';
  wrapper.title = tag;
  const card = document.createElement('button');
  card.type = 'button';
  card.className = 'album-card';
  card.title = tag;
  if (coverUrl) {
    const cover = document.createElement('img');
    cover.className = 'album-cover';
    const fullThumb = `${gridThumbUrl(coverUrl)}?full=1`;
    cover.src =
      coverFrame == null ? fullThumb : `${fullThumb}&frame=${encodeURIComponent(coverFrame)}`;
    // The thumbnail retains the original aspect ratio, so the focal position
    // calculated in source pixels also applies to the smaller image.
    if (coverFaces?.length && coverSize) {
      const position = albumCoverPosition(coverFaces, coverSize);
      if (position) {
        cover.style.objectFit = 'cover';
        cover.style.objectPosition = position;
      }
    }
    cover.alt = '';
    cover.loading = 'lazy';
    const frame = document.createElement('div');
    frame.className = 'album-cover-frame';
    const backdrop = document.createElement('img');
    backdrop.className = 'album-cover-backdrop';
    backdrop.src = cover.src;
    backdrop.alt = '';
    backdrop.loading = 'lazy';
    if (coverFrame != null)
      cover.addEventListener(
        'error',
        () => {
          cover.style.objectFit = 'contain';
          cover.style.objectPosition = 'center';
          cover.src = fullThumb;
          backdrop.src = fullThumb;
        },
        { once: true },
      );
    frame.append(backdrop, cover);
    card.appendChild(frame);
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
  const choose = document.createElement('button');
  choose.type = 'button';
  choose.className = 'album-cover-change secondary';
  choose.textContent = 'Change cover';
  choose.setAttribute('aria-label', `Change cover for ${tag}`);
  choose.addEventListener('click', () => openCoverPicker(tag));
  wrapper.append(card, choose);
  return wrapper;
}

const coverDialog = document.getElementById('album-cover-dialog');
const coverChoices = document.getElementById('album-cover-choices');
const coverStatus = document.getElementById('album-cover-status');
const coverMore = document.getElementById('album-cover-more');
let coverTag = '';
let coverOffset = 0;
let coverPickerRequest = 0;
async function loadCoverChoices() {
  const request = ++coverPickerRequest;
  coverMore.disabled = true;
  coverStatus.textContent = 'Loading…';
  try {
    const data = await fetchJson(
      `/api/media/media-list?vault=unvaulted&tag=${encodeURIComponent(coverTag)}&limit=100&offset=${coverOffset}`,
    );
    if (request !== coverPickerRequest) return;
    for (const file of data.files || []) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'album-cover-choice';
      button.setAttribute(
        'aria-label',
        `Select ${decodeURIComponent(file.url.split('/').pop())} as cover`,
      );
      const image = document.createElement('img');
      image.src = `${gridThumbUrl(file.url)}?full=1`;
      image.alt = '';
      image.loading = 'lazy';
      button.appendChild(image);
      button.addEventListener('click', () => saveCover(file.url));
      coverChoices.appendChild(button);
    }
    coverOffset += (data.files || []).length;
    coverMore.hidden = coverOffset >= data.total || !(data.files || []).length;
    coverStatus.textContent = '';
  } catch (err) {
    coverStatus.textContent = `Could not load media: ${err.message}`;
  } finally {
    if (request === coverPickerRequest) coverMore.disabled = false;
  }
}
function openCoverPicker(tag) {
  coverTag = tag;
  coverOffset = 0;
  coverChoices.replaceChildren();
  coverDialog.showModal();
  loadCoverChoices();
}
async function saveCover(url) {
  try {
    await fetchJson('/api/media/tags/cover', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tag: coverTag, url }),
    });
    coverPickerRequest++;
    coverDialog.close();
    await loadAlbums();
  } catch (err) {
    coverStatus.textContent = `Could not save cover: ${err.message}`;
  }
}
coverMore.addEventListener('click', loadCoverChoices);
document.getElementById('album-cover-reset').addEventListener('click', () => saveCover(null));
document.getElementById('album-cover-close').addEventListener('click', () => {
  coverPickerRequest++;
  coverDialog.close();
});

emptyCreate.addEventListener('click', () => editAlbum(null));
albumSort.addEventListener('change', renderAlbums);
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
  albumSearchDebounce = setTimeout(renderAlbums, 300);
});
