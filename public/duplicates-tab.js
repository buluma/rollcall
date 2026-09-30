'use strict';

/* global refreshUnknownPersons, formatBytes */

/* global dupScanBtn, dupScanStatusEl, dupBulkDeleteBtn */
/* global wireHoverPlay, fetchJson, partitionBatchDeleteResult, showToast */
/* global refreshCoverage, refreshMedia, refreshFavMedia, refreshPersons, activeTab */
/* global dupGroupsEl, dupEmptyState, dupBulkBarEl, dupBulkCountEl */

let dupScanning = false;
let dupHasScanned = false;
let dupLoadedScanAt = null;
let dupStatusRequestId = 0;
let dupPollTimer = null;
let dupGroups = [];
// Global across every group, not per-group — one "Delete selected" click is
// meant to clear out everything picked across the whole scan in one go, not
// just whichever group happens to be on screen.
let dupSelectedUrls = new Set();

function setDuplicateDefaultSelection() {
  dupSelectedUrls = new Set();
  for (const group of dupGroups) {
    // Only byte-identical files are safe to preselect. Older saved reports
    // omit matchType, so leave those untouched until a current scan replaces
    // them rather than guessing that visual similarity means duplication.
    if (group.files.every((file) => file.matchType === 'exact')) {
      for (const file of group.files.slice(1)) dupSelectedUrls.add(file.url);
    }
  }
}

function renderDuplicateScanSummary(data) {
  const skipped = Number(data.skipped) || 0;
  const skippedCopy = skipped ? ` ${skipped} could not be checked.` : '';
  dupScanStatusEl.textContent = `Checked ${data.total} files, found ${dupGroups.length} possible duplicate group${dupGroups.length === 1 ? '' : 's'}.${skippedCopy}`;
  if (typeof data.cached === 'number') {
    dupScanStatusEl.textContent += ` ${data.cached} cached, ${data.newlyHashed || 0} newly hashed. ${formatBytes(data.recoverableBytes || 0)} recoverable.`;
  }
  dupScanStatusEl.title =
    skipped && Array.isArray(data.failedUrls) ? data.failedUrls.join('\n') : '';
}

function renderDuplicates() {
  dupGroupsEl.innerHTML = '';
  dupEmptyState.hidden = dupScanning || dupGroups.length > 0;
  dupEmptyState.textContent = dupHasScanned
    ? 'No duplicates found.'
    : 'Run a scan to check for duplicate media.';
  for (const group of dupGroups) {
    dupGroupsEl.appendChild(renderDuplicateGroup(group));
  }
  updateDupBulkBar();
}

function renderDuplicateGroup(group) {
  const section = document.createElement('div');
  section.className = 'dup-group';

  const heading = document.createElement('h3');
  heading.className = 'dup-group-heading';
  const isExact = group.files.every((file) => file.matchType === 'exact');
  heading.textContent = isExact
    ? `Exact duplicates (${group.files.length})`
    : `Possible duplicates (${group.files.length})`;
  section.appendChild(heading);

  const strip = document.createElement('div');
  strip.className = 'media-grid dup-group-grid';
  for (const file of group.files) {
    strip.appendChild(renderDuplicateCard(file, group));
  }
  section.appendChild(strip);

  return section;
}

function renderDuplicateCard(file, group) {
  const card = document.createElement('div');
  card.className = 'media-card';
  card.classList.toggle('selected', dupSelectedUrls.has(file.url));

  const thumb = document.createElement('div');
  thumb.className = file.type === 'video' ? 'media-thumb is-video' : 'media-thumb';

  // Always-on checkbox (unlike the Photos tab's toggled select mode) — this
  // whole tab exists to review and clear out duplicates, so there's no
  // "browsing" state that a checkbox would clutter.
  const checkbox = document.createElement('input');
  checkbox.type = 'checkbox';
  checkbox.className = 'media-select-checkbox';
  checkbox.checked = dupSelectedUrls.has(file.url);
  checkbox.setAttribute('aria-label', 'Select this file for bulk delete');
  checkbox.addEventListener('click', (e) => e.stopPropagation());
  checkbox.addEventListener('change', () => {
    if (checkbox.checked) dupSelectedUrls.add(file.url);
    else dupSelectedUrls.delete(file.url);
    card.classList.toggle('selected', checkbox.checked);
    updateDupBulkBar();
  });
  thumb.appendChild(checkbox);

  if (file.type === 'video') {
    const video = document.createElement('video');
    video.src = file.url;
    video.preload = 'metadata';
    video.muted = true;
    video.playsInline = true;
    wireHoverPlay(video);
    thumb.appendChild(video);
  } else {
    const img = document.createElement('img');
    img.src = file.url;
    img.alt = file.url;
    img.loading = 'lazy';
    thumb.appendChild(img);
  }
  thumb.addEventListener('click', () => {
    checkbox.checked = !checkbox.checked;
    checkbox.dispatchEvent(new Event('change'));
  });
  card.appendChild(thumb);

  // An exact match is a full-file SHA-256 match. Similarity is retained only
  // for legacy reports, whose looser visual dHash result is not deletion-safe.
  if (typeof file.similarity === 'number') {
    const similarity = document.createElement('div');
    similarity.className = 'dup-similarity';
    similarity.textContent =
      file.matchType === 'exact' ? 'Exact file match' : `${file.similarity}% visual similarity`;
    card.appendChild(similarity);
  }

  const row = document.createElement('div');
  row.className = 'media-row';
  const keepBtn = document.createElement('button');
  keepBtn.type = 'button';
  keepBtn.className = 'media-delete-btn';
  keepBtn.textContent = 'Keep this one';
  keepBtn.title = 'Select every other exact duplicate in this group for delete, deselect this one';
  keepBtn.onclick = () => keepOnlyThisDuplicate(file, group);
  row.appendChild(keepBtn);
  const deleteBtn = document.createElement('button');
  deleteBtn.className = 'danger media-delete-btn';
  deleteBtn.textContent = 'Delete';
  deleteBtn.title = 'Delete just this file';
  deleteBtn.onclick = () => deleteDuplicateFile(file.url, group);
  row.appendChild(deleteBtn);
  card.appendChild(row);

  return card;
}

// One-click "keep this, flag the rest" — the common case (one clearly-best
// copy, the others are reposts/re-encodes to clear out) shouldn't need
// toggling N-1 checkboxes by hand every time. Only touches this group's own
// files' selection state, not the whole dupSelectedUrls set.
function keepOnlyThisDuplicate(keepFile, group) {
  for (const file of group.files) {
    if (file.url === keepFile.url) dupSelectedUrls.delete(file.url);
    else dupSelectedUrls.add(file.url);
  }
  renderDuplicates();
}

function updateDupBulkBar() {
  // Drop selections for files no longer in any group — a rescan replaces
  // dupGroups outright, so a stale selection from before would otherwise
  // keep counting files that aren't even shown anymore.
  const currentUrls = new Set(dupGroups.flatMap((g) => g.files.map((f) => f.url)));
  for (const url of dupSelectedUrls) {
    if (!currentUrls.has(url)) dupSelectedUrls.delete(url);
  }
  const n = dupSelectedUrls.size;
  dupBulkBarEl.hidden = n === 0;
  const selectedBytes = dupGroups
    .flatMap((group) => group.files)
    .filter((file) => dupSelectedUrls.has(file.url))
    .reduce((bytes, file) => bytes + (file.size || 0), 0);
  dupBulkCountEl.textContent = `${n} selected${selectedBytes ? ` · ${formatBytes(selectedBytes)}` : ''}`;
}

function applyDuplicateScanState(data) {
  clearTimeout(dupPollTimer);
  dupPollTimer = null;

  if (data.state === 'running') {
    dupScanning = true;
    dupScanBtn.disabled = true;
    const processed = Number(data.processed) || 0;
    const total = Number(data.total) || 0;
    dupScanStatusEl.textContent = `Scanning ${processed}/${total}…`;
    if (typeof data.cached === 'number') {
      dupScanStatusEl.textContent += ` ${data.cached} cached, ${data.newlyHashed || 0} newly hashed, ${data.failed || 0} failed.`;
    }
    renderDuplicates();
    dupPollTimer = setTimeout(loadDuplicateScanStatus, 750);
    return;
  }

  dupScanning = false;
  dupScanBtn.disabled = false;
  if (data.state === 'complete') {
    dupHasScanned = true;
    if (dupLoadedScanAt !== data.scannedAt) {
      dupGroups = data.groups || [];
      dupLoadedScanAt = data.scannedAt || null;
      setDuplicateDefaultSelection();
    }
    renderDuplicateScanSummary(data);
  } else if (data.state === 'failed') {
    dupHasScanned = false;
    dupScanStatusEl.textContent = `Scan failed: ${data.error || 'Unknown error'}`;
  } else {
    dupHasScanned = false;
    dupGroups = [];
    dupSelectedUrls.clear();
    dupLoadedScanAt = null;
    dupScanStatusEl.textContent = '';
    dupScanStatusEl.title = '';
  }
  renderDuplicates();
}

async function loadDuplicateScanStatus() {
  const requestId = ++dupStatusRequestId;
  try {
    const data = await fetchJson('/api/media/duplicates/status');
    if (requestId !== dupStatusRequestId) return;
    applyDuplicateScanState(data);
  } catch (err) {
    if (requestId !== dupStatusRequestId) return;
    dupScanning = false;
    dupScanBtn.disabled = false;
    dupScanStatusEl.textContent = `Could not load duplicate scan: ${err.message}`;
    renderDuplicates();
  }
}

// User-triggered rather than auto-run on tab open: loading a saved result is
// cheap, while hashing new or changed media remains an explicit action.
async function scanDuplicates() {
  if (dupScanning) return;
  dupScanning = true;
  dupScanBtn.disabled = true;
  dupScanStatusEl.textContent = 'Scanning…';
  dupGroups = [];
  dupSelectedUrls.clear();
  dupHasScanned = false;
  dupLoadedScanAt = null;
  renderDuplicates();
  try {
    const data = await fetchJson('/api/media/duplicates/scan', {
      method: 'POST',
    });
    applyDuplicateScanState(data);
    await loadDuplicateScanStatus();
  } catch (err) {
    dupScanning = false;
    dupScanBtn.disabled = false;
    dupScanStatusEl.textContent = `Scan failed: ${err.message}`;
    renderDuplicates();
  }
}

// Same confirm+DELETE flow as deleteMediaFile, but also drops the file out
// of the in-memory group (and the whole group once only one file is left in
// it — a "duplicate" of nothing) so the Duplicates tab doesn't need a full
// rescan just to reflect a delete it already knows about.
async function deleteDuplicateFile(url, group) {
  const label = decodeURIComponent(url.split('/').pop() || url);
  if (!window.confirm(`Delete "${label}"? This removes the file from disk and cannot be undone.`))
    return;
  try {
    await fetchJson('/api/media/media', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url }),
    });
    group.files = group.files.filter((f) => f.url !== url);
    dupSelectedUrls.delete(url);
    if (group.files.length < 2) {
      dupGroups = dupGroups.filter((g) => g.id !== group.id);
    }
    renderDuplicates();
    await refreshCoverage();
    await refreshMedia();
    if (activeTab === 'favorites') await refreshFavMedia(true);
    await refreshPersons();
    await refreshUnknownPersons();
  } catch (err) {
    showToast(`Delete failed: ${err.message}`, 'error');
  }
}

// Bulk counterpart to deleteDuplicateFile above — same batch-delete endpoint
// the Photos tab's bulk delete already uses (DELETE /api/media/batch).
async function bulkDeleteSelectedDuplicates() {
  const urls = Array.from(dupSelectedUrls);
  if (!urls.length) return;
  if (
    !window.confirm(
      `Delete ${urls.length} file${urls.length === 1 ? '' : 's'}? This removes them from disk and cannot be undone.`,
    )
  )
    return;
  try {
    const result = await fetchJson('/api/media/batch', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ urls }),
    });
    const { deletedUrls, failedUrls } = partitionBatchDeleteResult(result, urls);
    const deleted = new Set(deletedUrls);
    for (const group of dupGroups) {
      group.files = group.files.filter((f) => !deleted.has(f.url));
    }
    dupGroups = dupGroups.filter((g) => g.files.length > 1);
    dupSelectedUrls = new Set(failedUrls);
    renderDuplicates();
    await refreshCoverage();
    await refreshMedia();
    if (activeTab === 'favorites') await refreshFavMedia(true);
    await refreshPersons();
    await refreshUnknownPersons();
    if (failedUrls.length) {
      showToast(
        `${failedUrls.length} file${failedUrls.length === 1 ? '' : 's'} could not be deleted and remain selected.`,
        'error',
      );
    }
  } catch (err) {
    showToast(`Bulk delete failed: ${err.message}`, 'error');
  }
}

dupScanBtn.addEventListener('click', scanDuplicates);
dupBulkDeleteBtn.addEventListener('click', bulkDeleteSelectedDuplicates);
