'use strict';

/* global fetchJson, showToast */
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
  if (state === 'error') text.className = 'error';
  row.append(heading, text);
  maintenanceJobsEl.appendChild(row);
}

async function loadMaintenanceStatus() {
  maintenanceRefreshBtn.disabled = true;
  maintenanceJobsEl.innerHTML = '';
  try {
    const [index, duplicates, download, history] = await Promise.all([
      fetchJson('/api/media/index-status'),
      fetchJson('/api/media/duplicates/status'),
      fetchJson('/tiktok/download-profile/status'),
      fetchJson('/tiktok/download-history'),
    ]);
    addMaintenanceJob(
      'Face indexing',
      index.running ? `${index.phase}: ${index.done}/${index.total}` : 'Idle',
      index.error ? 'error' : 'ok',
    );
    addMaintenanceJob(
      'Duplicate scan',
      duplicates.state === 'running'
        ? 'Scan in progress'
        : duplicates.state === 'complete'
          ? 'Last scan complete'
          : 'No scan running',
      duplicates.state === 'failed' ? 'error' : 'ok',
    );
    addMaintenanceJob(
      'Profile and favorites download',
      download.running
        ? `${download.phase || 'Downloading'}: ${download.done || 0}/${download.total || 0}`
        : 'Idle',
      download.error ? 'error' : 'ok',
    );
    const latest = history.runs?.[0];
    addMaintenanceJob(
      'Latest scheduled/manual download',
      latest
        ? `${latest.trigger}: ${latest.downloaded} downloaded, ${latest.skipped} skipped`
        : 'No recorded runs yet',
      latest?.ok === false ? 'error' : 'ok',
    );
  } catch (err) {
    showToast(`Could not load maintenance status: ${err.message}`, 'error');
  } finally {
    maintenanceRefreshBtn.disabled = false;
  }
}

maintenanceRefreshBtn.addEventListener('click', loadMaintenanceStatus);
