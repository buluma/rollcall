'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const store = require('./sqliteStore');
const { MEDIA_EXTS } = require('./mediaScanner');

const day = 86400000;
const categories = ['offline', 'unreadable', 'missing', 'empty', 'mismatch', 'changed'];
// Status is polled every second while a check runs; full lists stay in SQLite.
const statusEntries = 100;
const unavailable = new Set([
  'ENOENT',
  'ENODEV',
  'ENXIO',
  'ESTALE',
  'ENOTCONN',
  'EHOSTDOWN',
  'EHOSTUNREACH',
  'ETIMEDOUT',
]);

function changed(before, after) {
  return (
    (before?.size != null && before.size !== after.size) ||
    (before?.mtimeMs != null && before.mtimeMs !== after.mtimeMs)
  );
}

async function inspectFile(location, baseline, previous, verify, signal) {
  const file = await fs.promises.open(
    location,
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
  );
  try {
    const stat = await file.stat();
    if (!stat.isFile()) throw new Error('Not regular media');
    const metadata = { size: stat.size, mtimeMs: stat.mtimeMs };
    if (!stat.size) return { metadata, result: 'empty' };
    // An accepted signature replaces the Vault size as the reference.
    const different = changed(previous, stat) || (!previous?.accepted && changed(baseline, stat));
    if (!verify || !/^[a-f0-9]{64}$/i.test(baseline?.sha256))
      return { metadata, result: different ? 'changed' : 'unverified' };
    const hash = crypto.createHash('sha256');
    const buffer = Buffer.allocUnsafe(256 * 1024);
    while (!signal.aborted) {
      const { bytesRead } = await file.read(buffer, 0, buffer.length, null);
      if (!bytesRead) break;
      hash.update(buffer.subarray(0, bytesRead));
    }
    signal.throwIfAborted();
    const after = await fs.promises.lstat(location);
    if (changed(stat, after) || stat.ino !== after.ino || stat.ctimeMs !== after.ctimeMs)
      return { result: 'changed' };
    return {
      metadata,
      result: hash.digest('hex') !== baseline.sha256.toLowerCase() ? 'mismatch' : 'verified',
    };
  } finally {
    await file.close();
  }
}

// The regular library scanner records discoveries. Walk independently so checking
// never imports media, follows symlinks or refreshes the hash being verified.
async function scan(root, inventory, verify, trigger, progress, signal) {
  const report = {
    trigger,
    verify,
    missing: [],
    offline: [],
    unreadable: [],
    empty: [],
    changed: [],
    unverified: 0,
    mismatch: [],
    verified: 0,
  };
  const previous = store.get('integrity-metadata') || {};
  const metadata = {};
  const expected = new Map(inventory().map((item) => [item.storageName, item]));
  const files = new Set();
  const vanished = new Set();
  const populated = new Set();
  const failed = new Set();
  function failure(rel, error) {
    if (failed.has(rel)) return;
    failed.add(rel);
    report[unavailable.has(error.code) ? 'offline' : 'unreadable'].push(rel);
  }
  function underFailure(rel) {
    let ancestor = rel;
    while (ancestor !== path.posix.dirname(ancestor) && !failed.has(ancestor))
      ancestor = path.posix.dirname(ancestor);
    return failed.has(ancestor);
  }
  async function walk(dir) {
    let entries;
    try {
      entries = await fs.promises.readdir(path.join(root, dir), { withFileTypes: true });
    } catch (error) {
      failure(dir, error);
      return;
    }
    for (const entry of entries) {
      signal.throwIfAborted();
      const rel = path.posix.join(dir, entry.name);
      if (entry.isDirectory() && !entry.name.startsWith('.')) await walk(rel);
      else if (entry.isFile() && MEDIA_EXTS.has(path.extname(entry.name).toLowerCase())) {
        files.add(rel);
        populated.add(dir);
        progress.total++;
      } else if (entry.isSymbolicLink() && expected.has(rel)) failure(rel, { code: 'ELOOP' });
    }
  }
  await walk('.');
  signal.throwIfAborted();
  progress.phase = 'checking';
  for (const rel of files) {
    signal.throwIfAborted();
    try {
      const { result, metadata: signature } = await inspectFile(
        path.join(root, rel),
        expected.get(rel),
        previous[rel],
        verify,
        signal,
      );
      // A changed file keeps its last accepted signature so it is reported
      // on every run until the user accepts the current version.
      if (result === 'changed') {
        if (previous[rel]) metadata[rel] = previous[rel];
      } else if (signature)
        metadata[rel] =
          previous[rel]?.accepted && !changed(previous[rel], signature) ? previous[rel] : signature;
      if (result === 'verified') report.verified++;
      else if (result === 'unverified') report.unverified++;
      else report[result].push(rel);
    } catch (error) {
      signal.throwIfAborted();
      // A file removed after the walk is absent, not offline, while its folder is readable.
      const folder = path.posix.dirname(rel);
      let folderError;
      if (error.code === 'ENOENT')
        folderError = await fs.promises.readdir(path.join(root, folder)).then(
          () => null,
          (cause) => cause,
        );
      if (folderError) failure(folder, folderError);
      else if (folderError === null) vanished.add(rel);
      else failure(rel, error);
    }
    signal.throwIfAborted();
    progress.done++;
  }
  // Absence is actionable only with positive evidence of storage in that folder,
  // and only for paths indexed both before and after the walk.
  const offline = new Set(report.offline);
  const current = new Set(inventory().map((item) => item.storageName));
  for (const rel of expected.keys()) {
    if ((files.has(rel) && !vanished.has(rel)) || !current.has(rel) || underFailure(rel)) continue;
    const parent = path.posix.dirname(rel);
    if (!populated.has(parent)) offline.add(parent);
    else report.missing.push(rel);
  }
  report.offline = [...offline];
  report.completedAt = Date.now();
  report.total = files.size;
  // Keep signatures for files that could not be reached this run.
  for (const [rel, signature] of Object.entries(previous))
    if (!(rel in metadata) && underFailure(rel)) metadata[rel] = signature;
  store.transaction(() => {
    store.set('integrity-metadata', metadata);
    store.set('integrity-report', report);
  });
  return report;
}

function summary(report) {
  if (!report) return report;
  const counts = { unverified: report.unverified };
  const result = { ...report, counts };
  for (const key of categories) {
    counts[key] = report[key].length;
    result[key] = report[key].slice(0, statusEntries);
  }
  return result;
}

// Schedules keep the local time of day they were saved at: the next run is the
// first anchor + k * interval still ahead, however late the previous one ran.
function nextRun({ days, anchor }, now) {
  const date = new Date(anchor);
  const at = (step) => new Date(date).setDate(date.getDate() + step * days);
  let step = Math.max(1, Math.floor((now - anchor) / (days * day)));
  while (step > 1 && at(step - 1) > now) step--;
  while (at(step) <= now) step++;
  return at(step);
}

// `onFinished` gets { report } or { error } after each check that was not cancelled.
function createIntegrity(root, inventory, onFinished) {
  let report = store.get('integrity-report');
  let schedule = store.get('integrity-schedule') || { days: 0, verify: false, next: null };
  let progress = { state: 'idle' };
  let controller;
  function start(verify, trigger = 'manual') {
    if (controller) return false;
    controller = new globalThis.AbortController();
    progress = { state: 'running', phase: 'listing', done: 0, total: 0 };
    let outcome;
    return scan(root, inventory, verify, trigger, progress, controller.signal)
      .then((result) => {
        report = result;
        progress.state = 'complete';
        outcome = { report };
      })
      .catch((error) => {
        if (!controller.signal.aborted) {
          require('./logger').error(`Integrity check failed: ${error.name}: ${error.message}`);
          outcome = { error };
        }
        progress.state = controller.signal.aborted ? 'cancelled' : 'failed';
      })
      .finally(() => {
        controller = null;
      })
      .then(() => outcome && onFinished?.(outcome))
      .catch((error) => {
        require('./logger').warn(`Integrity alert failed: ${error.message}`);
      });
  }
  function saveSchedule(value) {
    store.set('integrity-schedule', value);
    schedule = value;
  }
  function scheduleCheck(days, verify, now = Date.now()) {
    const value = { days, verify, anchor: days ? now : null, next: null };
    if (days) value.next = nextRun(value, now);
    saveSchedule(value);
  }
  // Records the current size and modification time of reported changed files
  // as their new reference. Reads metadata only; originals are never touched.
  async function accept(completedAt, paths) {
    if (controller) throw Object.assign(new Error('Integrity check running'), { status: 409 });
    if (!report || report.completedAt !== completedAt)
      throw Object.assign(new Error('Report changed. Refresh checks before accepting.'), {
        status: 409,
      });
    const reported = new Set(report.changed);
    const selected = paths ?? report.changed;
    if (selected.some((rel) => !reported.has(rel)))
      throw Object.assign(new Error('File not reported as changed'), { status: 400 });
    const signatures = {};
    for (const rel of new Set(selected)) {
      const stat = await fs.promises.lstat(path.join(root, rel)).catch(() => null);
      if (stat?.isFile())
        signatures[rel] = { size: stat.size, mtimeMs: stat.mtimeMs, accepted: true };
    }
    if (controller || report.completedAt !== completedAt)
      throw Object.assign(new Error('Report changed. Refresh checks before accepting.'), {
        status: 409,
      });
    const updated = { ...report, changed: report.changed.filter((rel) => !signatures[rel]) };
    store.transaction(() => {
      store.set('integrity-metadata', { ...store.get('integrity-metadata'), ...signatures });
      store.set('integrity-report', updated);
    });
    report = updated;
    return Object.keys(signatures).length;
  }
  return {
    start,
    accept,
    schedule: scheduleCheck,
    status: () => ({
      ...progress,
      running: Boolean(controller),
      schedule,
      report: summary(report),
    }),
    cancel: () => controller?.abort(),
    // A busy tick is skipped without advancing the schedule, so the next tick retries.
    tick(now = Date.now(), busy = false) {
      if (controller || busy || !schedule.days || now < schedule.next) return;
      // Schedules saved before anchors existed were set one interval ahead.
      const anchor = schedule.anchor ?? schedule.next - schedule.days * day;
      saveSchedule({ ...schedule, anchor, next: nextRun({ days: schedule.days, anchor }, now) });
      return start(schedule.verify, 'scheduled');
    },
  };
}

module.exports = { createIntegrity };
