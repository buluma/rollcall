'use strict';

/* global fetchJson */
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
