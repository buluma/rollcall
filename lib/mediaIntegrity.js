'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const store = require('./sqliteStore');
const { MEDIA_EXTS } = require('./mediaScanner');

const day = 86400000;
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
    const different = changed(baseline, stat) || changed(previous, stat);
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
    unverified: [],
    mismatch: [],
    verified: 0,
  };
  const previous = store.get('integrity-metadata') || {};
  const metadata = { ...previous };
  const expected = new Map(inventory().map((item) => [item.storageName, item]));
  const files = new Set();
  const populated = new Set();
  const failed = new Set();
  function failure(rel, error) {
    failed.add(rel);
    report[unavailable.has(error.code) ? 'offline' : 'unreadable'].push(rel);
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
      if (signature) metadata[rel] = signature;
      if (result === 'verified') report.verified++;
      else report[result].push(rel);
    } catch (error) {
      signal.throwIfAborted();
      failure(rel, error);
    }
    signal.throwIfAborted();
    progress.done++;
  }
  // Absence is actionable only with positive evidence of storage in that folder.
  const offline = new Set(report.offline);
  for (const rel of expected.keys()) {
    if (files.has(rel) || failed.has(rel)) continue;
    const parent = path.posix.dirname(rel);
    let ancestor = parent;
    while (ancestor !== path.posix.dirname(ancestor) && !failed.has(ancestor))
      ancestor = path.posix.dirname(ancestor);
    if (failed.has(ancestor)) continue;
    if (!populated.has(parent)) offline.add(parent);
    else report.missing.push(rel);
  }
  report.offline = [...offline];
  report.completedAt = Date.now();
  report.total = files.size;
  store.transaction(() => {
    store.set('integrity-metadata', metadata);
    store.set('integrity-report', report);
  });
  return report;
}

function createIntegrity(root, inventory) {
  let report = store.get('integrity-report');
  let schedule = store.get('integrity-schedule') || { days: 0, verify: false, next: null };
  let progress = { state: 'idle' };
  let controller;
  function start(verify, trigger = 'manual') {
    if (controller) return false;
    controller = new globalThis.AbortController();
    progress = { state: 'running', phase: 'listing', done: 0, total: 0 };
    return scan(root, inventory, verify, trigger, progress, controller.signal)
      .then((result) => {
        report = result;
        progress.state = 'complete';
      })
      .catch((error) => {
        if (!controller.signal.aborted)
          require('./logger').error('Integrity check failed: ' + error.name);
        progress.state = controller.signal.aborted ? 'cancelled' : 'failed';
      })
      .finally(() => {
        controller = null;
      });
  }
  function scheduleCheck(days, verify, now = Date.now()) {
    const value = { days, verify, next: days ? now + days * day : null };
    store.set('integrity-schedule', value);
    schedule = value;
  }
  return {
    start,
    schedule: scheduleCheck,
    status: () => ({ ...progress, running: Boolean(controller), schedule, report }),
    cancel: () => controller?.abort(),
    tick(now = Date.now()) {
      if (controller || !schedule.days || now < schedule.next) return;
      scheduleCheck(schedule.days, schedule.verify, now);
      return start(schedule.verify, 'scheduled');
    },
  };
}

module.exports = { createIntegrity };
