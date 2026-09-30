'use strict';

/* global fetchJson, gridThumbUrl, openLightbox */
/* exported loadMaintenanceStatus */

const maintenanceRefreshBtn = document.getElementById('maintenance-refresh-btn');
const maintenanceJobsEl = document.getElementById('maintenance-jobs');

function addMaintenanceJob(title, detail, state) {
  const row = document.createElement('div');
  row.className = 'duplicate-suggestion-row';
  const heading = document.createElement('strong');
  heading.textContent = title;
  const text = document.createElement('span');
  text.textContent = detail;
  if (state === 'error') text.className = 'maintenance-error';
  row.append(heading, text);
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
  const { detail, state } = describe(result.value);
  addMaintenanceJob(title, detail, state);
}

function describeIndexStatus(index) {
  if (index.error) return { detail: `Failed: ${index.error}`, state: 'error' };
  return {
    detail: index.running ? `${index.phase}: ${index.done}/${index.total}` : 'Idle',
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
  const reason = failed && latest.error ? ` (${latest.error})` : '';
  return {
    detail: `${latest.trigger}: ${latest.downloaded} downloaded, ${latest.skipped} skipped${reason}`,
    state: failed ? 'error' : 'ok',
  };
}

async function loadMaintenanceStatus() {
  refreshSimilarShots();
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
    if (repair) await fetchJson('/api/media/reconciliation/repair', { method: 'POST' });
    const report = await fetchJson('/api/media/reconciliation');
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
    reconciliationReady = report.missing.length > 0;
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
async function refreshSimilarShots() {
  clearTimeout(similarTimer);
  try {
    const report = await fetchJson('/api/media/similar-shots');
    similarScan.disabled = report.state === 'running';
    similarStatus.textContent =
      report.state === 'failed'
        ? report.error
        : `${report.state}: ${report.done || 0}/${report.total || 0} · ${report.reused || 0} cached · ${report.failed || 0} unreadable`;
    if (report.state === 'running') similarTimer = setTimeout(refreshSimilarShots, 1500);
    if (report.state !== 'complete') return;
    similarGroups.replaceChildren();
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
    similarScan.disabled = false;
    similarStatus.textContent = error.message;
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
