'use strict';

/* global followingUsernameInput, followingLoadBtn, followingStatusEl, followingListEl */
/* global followingMoreBtn, followingEmptyState, fetchJson, pollDownloadProfileProgress */
/* global refreshMedia, pollWhileIndexing, pendingIndexingStatusEl: writable */
/* exported loadFollowingIfNeeded */

const FOLLOWING_HANDLE_STORAGE_KEY = 'following-last-handle';
const FOLLOWING_PAGE_SIZE = 30;
let followingUsers = [];
let followingUsername = '';
let followingCount = 30;
let followingHasMore = false;
let followingLoading = false;
let followingLoaded = false;

function loadFollowingHandlePreference() {
  try {
    return localStorage.getItem(FOLLOWING_HANDLE_STORAGE_KEY) || '';
  } catch {
    return '';
  }
}

function saveFollowingHandlePreference(handle) {
  try {
    if (handle) localStorage.setItem(FOLLOWING_HANDLE_STORAGE_KEY, handle);
  } catch {
    // ignore — preference just won't persist across reloads
  }
}

function loadFollowingIfNeeded() {
  if (!followingLoaded) return loadFollowing(true);
}

async function loadFollowing(reset) {
  if (followingLoading) return;
  followingLoading = true;
  followingLoadBtn.disabled = true;
  followingMoreBtn.disabled = true;
  let requestedCount = followingCount;
  if (reset) {
    if (!followingUsernameInput.value.trim()) {
      followingUsernameInput.value = loadFollowingHandlePreference();
    }
    followingUsername = followingUsernameInput.value.trim();
    requestedCount = FOLLOWING_PAGE_SIZE;
    followingUsers = [];
    followingHasMore = false;
    renderFollowing();
  } else {
    requestedCount += FOLLOWING_PAGE_SIZE;
  }
  followingStatusEl.textContent = 'Loading…';
  try {
    const params = new URLSearchParams({ count: String(requestedCount) });
    if (followingUsername) params.set('username', followingUsername);
    const data = await fetchJson(`/tiktok/following?${params.toString()}`);
    followingCount = requestedCount;
    followingUsername = data.username;
    if (!followingUsernameInput.value.trim()) {
      followingUsernameInput.value = followingUsername;
    }
    saveFollowingHandlePreference(followingUsername);
    followingUsers = data.users || [];
    followingHasMore = Boolean(data.hasMore);
    followingLoaded = true;
    const inLibraryCount = followingUsers.filter((u) => u.inLibrary).length;
    const ofTotal = typeof data.total === 'number' ? ` of ${data.total}` : '';
    followingStatusEl.textContent = `@${followingUsername}: showing ${followingUsers.length}${ofTotal} followed account${followingUsers.length === 1 ? '' : 's'}, ${inLibraryCount} already in library.`;
    renderFollowing();
  } catch (err) {
    followingStatusEl.textContent = `Load failed: ${err.message}`;
  } finally {
    followingLoading = false;
    followingLoadBtn.disabled = false;
    followingMoreBtn.disabled = false;
  }
}

function renderFollowing() {
  followingListEl.innerHTML = '';
  followingEmptyState.hidden = !followingLoaded || followingUsers.length > 0;
  for (const user of followingUsers) {
    followingListEl.appendChild(renderFollowingCard(user));
  }
  followingMoreBtn.hidden = !followingHasMore;
}

function renderFollowingCard(user) {
  const card = document.createElement('div');
  card.className = 'following-card';
  card.classList.toggle('in-library', Boolean(user.inLibrary));

  const badge = document.createElement('span');
  badge.className = 'following-badge';
  badge.textContent = user.inLibrary ? 'In library' : 'New';
  card.appendChild(badge);

  const avatar = document.createElement('img');
  avatar.className = 'following-avatar';
  avatar.src = user.avatar || '';
  avatar.alt = user.nickname || user.uniqueId || '';
  avatar.loading = 'lazy';
  card.appendChild(avatar);

  const name = document.createElement('div');
  name.className = 'following-nickname';
  name.textContent = user.nickname || user.uniqueId || 'Unknown';
  card.appendChild(name);

  const handle = document.createElement('a');
  handle.className = 'following-handle';
  handle.textContent = `@${user.uniqueId}`;
  handle.href = `https://www.tiktok.com/@${user.uniqueId}`;
  handle.target = '_blank';
  handle.rel = 'noopener noreferrer';
  card.appendChild(handle);

  if (user.personId) {
    const personLink = document.createElement('a');
    personLink.className = 'following-person-link';
    personLink.textContent = user.personName || 'View person';
    personLink.href = `/person.html?id=${encodeURIComponent(user.personId)}`;
    card.appendChild(personLink);
  } else if (!user.inLibrary) {
    const downloadBtn = document.createElement('button');
    downloadBtn.className = 'following-download-btn';
    downloadBtn.type = 'button';
    downloadBtn.textContent = 'Download profile';
    const status = document.createElement('span');
    status.className = 'following-download-status';
    downloadBtn.addEventListener('click', () =>
      downloadFollowingProfile(user.uniqueId, downloadBtn, status),
    );
    card.appendChild(downloadBtn);
    card.appendChild(status);
  }

  return card;
}

async function downloadFollowingProfile(username, button, statusEl) {
  button.disabled = true;
  statusEl.classList.remove('error', 'success');
  statusEl.textContent = 'Downloading…';
  let pollActive = true;
  const progressTimer = setInterval(
    () => pollDownloadProfileProgress(statusEl, null, () => pollActive),
    1000,
  );
  try {
    const result = await fetchJson('/tiktok/download-profile', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username }),
    });
    pollActive = false;
    statusEl.classList.add('success');
    statusEl.textContent = `Downloaded ${result.downloaded}, skipped ${result.skipped}${result.failed.length ? `, ${result.failed.length} failed` : ''}.`;
    if (result.downloaded > 0) {
      if (pendingIndexingStatusEl !== statusEl) pendingIndexingStatusEl = statusEl;
      await refreshMedia();
      pollWhileIndexing();
    }
  } catch (err) {
    pollActive = false;
    statusEl.classList.add('error');
    statusEl.textContent = `Download failed: ${err.message}`;
  } finally {
    clearInterval(progressTimer);
    button.disabled = false;
  }
}

followingLoadBtn.addEventListener('click', () => loadFollowing(true));
followingMoreBtn.addEventListener('click', () => loadFollowing(false));
