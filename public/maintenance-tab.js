'use strict';

/* global fetchJson, gridThumbUrl, openLightbox */
/* exported loadMaintenanceStatus */

const maintenanceRefreshBtn = document.getElementById('maintenance-refresh-btn');
const maintenanceJobsEl = document.getElementById('maintenance-jobs');

function addMaintenanceJob(title, detail, state, items = []) {
  const row = document.createElement('div');
  row.className = 'duplicate-suggestion-row';
  const heading = document.createElement('strong');
  heading.textContent = title;
  const text = document.createElement('span');
  text.textContent = detail;
  if (state === 'error') text.className = 'maintenance-error';
  row.append(heading, text);
  if (items.length) {
    const details = document.createElement('details');
    details.className = 'maintenance-error-list';
    const summary = document.createElement('summary');
    summary.textContent = 'Show errors';
    const list = document.createElement('ul');
    for (const item of items) {
      const entry = document.createElement('li');
      entry.textContent = item;
      list.appendChild(entry);
    }
    details.append(summary, list);
    row.appendChild(details);
  }
  maintenanceJobsEl.appendChild(row);
}

// Each endpoint is reported on its own row so one that is unavailable (e.g.
// /tiktok/* is only mounted when ROLLCALL_MEDIA_DIR is set) doesn't blank
// the jobs that did respond.
function addMaintenanceResult(title, result, describe) {
  if (result.status === 'rejected') {
    addMaintenanceJob(title, `Status unavailable: ${result.reason.message}`, 'error');
    return;
  }
  const { detail, state, items } = describe(result.value);
  addMaintenanceJob(title, detail, state, items);
}

function describeIndexStatus(index) {
  if (index.error) return { detail: `Failed: ${index.error}`, state: 'error' };
  return {
    detail: index.running
      ? `${index.phase}: ${index.done}/${index.total}${index.clusterRetries ? ` · ${index.clusterRetries} clustering retries` : ''}`
      : 'Idle',
    state: 'ok',
  };
}

function describeDuplicateScan(duplicates) {
  if (duplicates.state === 'failed') {
    const reason = duplicates.error ? `: ${duplicates.error}` : '';
    return { detail: `Scan failed${reason}`, state: 'error' };
  }
  return {
    detail:
      duplicates.state === 'running'
        ? 'Scan in progress'
        : duplicates.state === 'complete'
          ? 'Last scan complete'
          : 'No scan running',
    state: 'ok',
  };
}

function describeDownloadStatus(download) {
  if (download.error) return { detail: `Failed: ${download.error}`, state: 'error' };
  if (!download.running) return { detail: 'Idle', state: 'ok' };
  const failed = download.failed ? `, ${download.failed} failed` : '';
  return {
    detail: `${download.phase || 'Downloading'}: ${download.done || 0}/${download.total || 0}${failed}`,
    state: 'ok',
  };
}

function describeLatestDownload(history) {
  const latest = history.runs?.[0];
  if (!latest) return { detail: 'No recorded runs yet', state: 'ok' };
  const failed = latest.ok === false;
  const summary = `${latest.trigger}: ${latest.downloaded} downloaded, ${latest.skipped} skipped`;
  // A favorites run joins one "handle: reason" entry per failed account
  // with "; " (see tiktokRoutes.js) — a list reads better than one long line.
  const errors = failed && latest.error ? latest.error.split('; ') : [];
  if (errors.length > 1)
    return { detail: `${summary}, ${errors.length} errors`, state: 'error', items: errors };
  return {
    detail: errors.length ? `${summary} (${errors[0]})` : summary,
    state: failed ? 'error' : 'ok',
  };
}

// history and similar-shots are Vault-gated server-side (they can surface
// vaulted files); say so rather than echoing the bare 403 text.
function maintenanceErrorMessage(error) {
  return /unlock vault/i.test(error.message)
    ? 'Locked: results can include Vault items. Unlock the Vault to see them.'
    : error.message;
}

async function loadMaintenanceStatus() {
  refreshSimilarShots();
  loadOperationHistory();
  maintenanceRefreshBtn.disabled = true;
  maintenanceJobsEl.innerHTML = '';
  try {
    const [index, duplicates, download, history] = await Promise.allSettled([
      fetchJson('/api/media/index-status'),
      fetchJson('/api/media/duplicates/status'),
      fetchJson('/tiktok/download-profile/status'),
      fetchJson('/tiktok/download-history'),
    ]);
    addMaintenanceResult('Face indexing', index, describeIndexStatus);
    addMaintenanceResult('Duplicate scan', duplicates, describeDuplicateScan);
    addMaintenanceResult('Profile and favorites download', download, describeDownloadStatus);
    addMaintenanceResult('Latest scheduled/manual download', history, describeLatestDownload);
  } finally {
    maintenanceRefreshBtn.disabled = false;
  }
}

maintenanceRefreshBtn.addEventListener('click', loadMaintenanceStatus);

const reconcileInspect = document.getElementById('reconcile-inspect');
const reconcileRepair = document.getElementById('reconcile-repair');
const reconcileIndex = document.getElementById('reconcile-index');
const reconcileReport = document.getElementById('reconcile-report');
let reconciliationReady = false;
let reconciliationPreview;
async function inspectLibrary(repair = false) {
  if (
    repair &&
    (!reconciliationReady ||
      !window.confirm(
        'Remove index references to files currently missing from disk? People with no remaining faces may be removed. Media files and metadata will be preserved.',
      ))
  )
    return;
  reconcileInspect.disabled = true;
  reconcileRepair.disabled = true;
  reconciliationReady = false;
  reconcileIndex.disabled = true;
  try {
    if (repair) {
      const confirmLargeRepair =
        reconciliationPreview.largeRepair &&
        window.confirm(
          'This removes references to at least 25% of tracked media. Verify the mount and affected people before proceeding. A database backup will be saved.',
        );
      if (reconciliationPreview.largeRepair && !confirmLargeRepair) {
        reconciliationReady = true;
        return;
      }
      await fetchJson('/api/media/reconciliation/repair', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          previewDigest: reconciliationPreview.previewDigest,
          confirmLargeRepair: Boolean(confirmLargeRepair),
        }),
      });
    }
    const report = await fetchJson('/api/media/reconciliation');
    reconciliationPreview = report;
    reconcileReport.replaceChildren();
    const summary = document.createElement('p');
    summary.textContent = `${report.diskCount} files on disk · ${report.indexedCount} indexed records`;
    reconcileReport.appendChild(summary);
    for (const [label, urls] of [
      ['Missing files', report.missing],
      ['Unindexed files', report.unindexed],
      ['Metadata without a file (retained)', report.staleMetadata],
    ]) {
      const details = document.createElement('details');
      const heading = document.createElement('summary');
      heading.textContent = `${label}: ${urls.length}`;
      details.appendChild(heading);
      for (const url of urls.slice(0, 100)) {
        const row = document.createElement('p');
        row.textContent = url;
        details.appendChild(row);
      }
      if (urls.length > 100) details.append('Showing the first 100 entries.');
      reconcileReport.appendChild(details);
    }
    const people = document.createElement('details');
    const title = document.createElement('summary');
    title.textContent = `Affected people: ${(report.affectedPeople || []).length}`;
    people.appendChild(title);
    for (const person of report.affectedPeople || []) {
      const row = document.createElement('p');
      row.textContent = `${person.name || person.id}: ${person.removed ? 'person will be removed' : 'missing media references will be removed'}`;
      people.appendChild(row);
    }
    reconcileReport.appendChild(people);
    if (report.blockedReason) {
      const warning = document.createElement('p');
      warning.textContent = report.blockedReason;
      warning.className = 'maintenance-error';
      reconcileReport.appendChild(warning);
    }
    reconciliationReady = report.missing.length > 0 && !report.blockedReason;
    reconcileIndex.disabled = report.unindexed.length === 0;
  } catch (error) {
    reconcileReport.textContent = error.message;
  } finally {
    reconcileInspect.disabled = false;
    reconcileRepair.disabled = !reconciliationReady;
  }
}
reconcileInspect.addEventListener('click', () => inspectLibrary());
reconcileRepair.addEventListener('click', () => inspectLibrary(true));

const similarScan = document.getElementById('similar-scan');
const similarStatus = document.getElementById('similar-status');
const similarGroups = document.getElementById('similar-groups');
let similarTimer;
let similarOffset = 0;
let similarRequestId = 0;
const similarCancel = document.getElementById('similar-cancel');
const similarLoadMore = document.getElementById('similar-load-more');
async function refreshSimilarShots(append = false) {
  const requestId = ++similarRequestId;
  similarLoadMore.disabled = true;
  clearTimeout(similarTimer);
  try {
    const report = await fetchJson(
      `/api/media/similar-shots?offset=${append ? similarOffset : 0}&limit=20`,
    );
    if (requestId !== similarRequestId) return;
    similarCancel.hidden = report.state !== 'running';
    similarScan.disabled = report.state === 'running';
    similarStatus.textContent =
      report.state === 'failed'
        ? report.error
        : `${report.state}${report.phase ? ` (${report.phase})` : ''}: ${report.done || 0}/${report.total || 0} · ${report.reused || 0} cached · ${report.failed || 0} unreadable${report.completedAt ? ` · ${new Date(report.completedAt).toLocaleString()}` : ''}`;
    if (report.state === 'running') similarTimer = setTimeout(refreshSimilarShots, 1500);
    if (report.state !== 'complete') {
      similarLoadMore.hidden = true;
      similarGroups.replaceChildren();
      return;
    }
    if (!append) similarGroups.replaceChildren();
    similarOffset = report.offset + report.groups.length;
    similarLoadMore.hidden = similarOffset >= report.groupCount;
    if (!report.groups.length)
      similarGroups.textContent = 'No similar shots found at this tolerance.';
    for (const group of report.groups) {
      const row = document.createElement('div');
      row.className = 'similar-shot-group';
      for (const file of group.files) {
        const button = document.createElement('button');
        button.type = 'button';
        const image = document.createElement('img');
        image.src = gridThumbUrl(file.url);
        image.alt = file.url.split('/').pop();
        image.loading = 'lazy';
        const caption = document.createElement('span');
        caption.textContent = `Difference from first: ${file.distance}/64`;
        button.append(image, caption);
        button.addEventListener('click', () =>
          openLightbox(group.files, group.files.indexOf(file)),
        );
        row.appendChild(button);
      }
      similarGroups.appendChild(row);
    }
  } catch (error) {
    if (requestId !== similarRequestId) return;
    similarScan.disabled = false;
    similarGroups.replaceChildren();
    similarLoadMore.hidden = true;
    similarStatus.textContent = maintenanceErrorMessage(error);
  } finally {
    if (requestId === similarRequestId) similarLoadMore.disabled = false;
  }
}
similarScan.addEventListener('click', async () => {
  similarScan.disabled = true;
  similarGroups.replaceChildren();
  try {
    await fetchJson('/api/media/similar-shots/scan', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        threshold: Number(document.getElementById('similar-threshold').value),
      }),
    });
    await refreshSimilarShots();
  } catch (error) {
    similarScan.disabled = false;
    similarStatus.textContent = error.message;
  }
});

reconcileIndex.addEventListener('click', async () => {
  reconcileIndex.disabled = true;
  try {
    const result = await fetchJson('/api/media/reconciliation/index-unindexed', { method: 'POST' });
    reconcileReport.textContent = `Queued ${result.total} unindexed files. Inspect again after face indexing finishes.`;
    reconciliationReady = false;
    reconcileRepair.disabled = true;
    await loadMaintenanceStatus();
  } catch (error) {
    reconcileReport.textContent = error.message;
  }
});

async function loadOperationHistory() {
  const history = document.getElementById('operation-history');
  try {
    const data = await fetchJson('/api/media/operation-history');
    history.replaceChildren();
    if (!data.operations.length) history.textContent = 'No recorded operations yet.';
    for (const operation of data.operations) {
      const row = document.createElement('p');
      row.textContent =
        operation.type === 'person_merge'
          ? `${new Date(operation.createdAt).toLocaleString()}: ${operation.sourceName || operation.sourceId} → ${operation.targetName || operation.targetId} (${operation.faceCount} faces)`
          : `${new Date(operation.createdAt).toLocaleString()}: repaired ${operation.missingCount} missing references. Backup: ${operation.backup}`;
      history.appendChild(row);
    }
  } catch (error) {
    history.textContent = /unlock vault/i.test(error.message)
      ? maintenanceErrorMessage(error)
      : `History unavailable: ${error.message}`;
  }
}

similarLoadMore.addEventListener('click', () => refreshSimilarShots(true));
similarCancel.addEventListener('click', async () => {
  similarCancel.disabled = true;
  try {
    await fetchJson('/api/media/similar-shots/cancel', { method: 'POST' });
    await refreshSimilarShots();
  } catch (error) {
    similarStatus.textContent = error.message;
  } finally {
    similarCancel.disabled = false;
  }
});
