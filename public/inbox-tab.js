'use strict';
/* global fetchJson, buildMediaCard, openLightbox, lightboxFavoriteOptions, deleteMediaFile */
/* global renderGridSkeleton, formatDate, showToast */
/* exported loadInbox */

const inboxGrid = document.getElementById('inbox-grid');
const inboxScope = document.getElementById('inbox-scope');
const inboxFilter = document.getElementById('inbox-filter');
const inboxStatus = document.getElementById('inbox-status');
const inboxMore = document.getElementById('inbox-load-more');
const inboxReviewPage = document.getElementById('inbox-review-page');
const inboxRefresh = document.getElementById('inbox-refresh');
let inboxFiles = [];
let inboxTotal = 0;
let inboxRequest = 0;
let inboxLoading = false;
let inboxWriting = false;

for (const [select, key] of [
  [inboxScope, 'inboxScope'],
  [inboxFilter, 'inboxFilter'],
]) {
  try {
    const stored = localStorage.getItem(key);
    if ([...select.options].some((option) => option.value === stored)) select.value = stored;
  } catch {
    /* Storage is optional. */
  }
  select.addEventListener('change', () => {
    try {
      localStorage.setItem(key, select.value);
    } catch {
      /* Storage is optional. */
    }
    loadInbox(true);
  });
}

function renderInbox() {
  inboxGrid.innerHTML = '';
  inboxGrid.setAttribute('aria-busy', 'false');
  for (const file of inboxFiles) {
    const card = buildMediaCard(file, {
      onOpen: () =>
        openLightbox(inboxFiles, inboxFiles.indexOf(file), {
          favorite: lightboxFavoriteOptions,
          delete: { onDelete: deleteMediaFile },
        }),
    });
    const arrival = document.createElement('div');
    arrival.className = 'media-date';
    arrival.textContent = `${file.provenance.arrivalBasis === 'discovered' ? 'Discovered' : 'Arrived'} ${formatDate(file.provenance.arrivedAt)}`;
    const review = document.createElement('button');
    review.type = 'button';
    review.className = 'inbox-review-btn';
    review.textContent = file.inboxReviewedAt ? 'Mark unreviewed' : 'Mark reviewed';
    review.disabled = inboxWriting;
    review.addEventListener('click', () => reviewInbox([file.url], !file.inboxReviewedAt));
    card.append(arrival, review);
    inboxGrid.appendChild(card);
  }
  inboxMore.hidden = inboxFiles.length >= inboxTotal;
  inboxMore.disabled = inboxLoading || inboxWriting;
  inboxReviewPage.disabled = inboxWriting || !inboxFiles.some((file) => !file.inboxReviewedAt);
  inboxScope.disabled = inboxWriting;
  inboxFilter.disabled = inboxWriting;
  inboxRefresh.disabled = inboxWriting || inboxLoading;
}

async function loadInbox(reset = true) {
  const id = ++inboxRequest;
  inboxLoading = true;
  inboxMore.disabled = true;
  inboxRefresh.disabled = true;
  if (reset && !inboxFiles.length) renderGridSkeleton(inboxGrid, 8);
  try {
    const query = new URLSearchParams({
      limit: '60',
      offset: String(reset ? 0 : inboxFiles.length),
      inbox: inboxFilter.value,
      vault: inboxScope.value,
    });
    const data = await fetchJson(`/api/media/media-list?${query}`);
    if (id !== inboxRequest) return;
    inboxFiles = reset ? data.files || [] : inboxFiles.concat(data.files || []);
    inboxTotal = data.total;
    inboxStatus.textContent = inboxTotal
      ? `${inboxTotal} ${inboxFilter.value === 'unreviewed' ? 'unreviewed ' : ''}arrival${inboxTotal === 1 ? '' : 's'}`
      : `No ${inboxFilter.value === 'unreviewed' ? 'unreviewed ' : ''}arrivals in this scope.`;
  } catch (error) {
    if (id !== inboxRequest) return;
    // Never leave previously unlocked Vault cards visible after a locked response.
    inboxFiles = [];
    inboxTotal = 0;
    inboxStatus.textContent = /vault locked/i.test(error.message)
      ? 'Vault locked. Unlock it from Vault, then return to Inbox.'
      : `Could not load inbox: ${error.message}`;
  } finally {
    if (id === inboxRequest) {
      inboxLoading = false;
      renderInbox();
    }
  }
}

async function reviewInbox(urls, reviewed = true) {
  if (inboxWriting || !urls.length) return;
  inboxWriting = true;
  renderInbox();
  try {
    for (let offset = 0; offset < urls.length; offset += 500) {
      await fetchJson('/api/media/inbox/review', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ urls: urls.slice(offset, offset + 500), reviewed }),
      });
    }
    window.dispatchEvent(new Event('inbox-reviewed'));
    await loadInbox(true);
  } catch (error) {
    showToast(`Could not update review status: ${error.message}`, 'error');
  } finally {
    inboxWriting = false;
    renderInbox();
  }
}

inboxMore.addEventListener('click', () => loadInbox(false));
inboxRefresh.addEventListener('click', () => loadInbox(true));
inboxReviewPage.addEventListener('click', () =>
  reviewInbox(inboxFiles.filter((file) => !file.inboxReviewedAt).map((file) => file.url)),
);
