'use strict';

const { randomUUID } = require('node:crypto');
const RUNS = 'download-runs';
// Every Downloads poll reads all retained runs, so history is kept for 90 days
// rather than forever. A profile last synced before that shows as never synced.
const RETENTION_MS = 90 * 86400000;
// A failed listing is retried with this stored handle, so it must accept every
// URL form tiktokProfileScraper's normaliseUsername does (any tiktok.com
// subdomain, with or without a scheme). Otherwise a retry re-lists a different
// account, such as "@https".
function handle(input) {
  return (
    input
      .trim()
      .match(/^(?:(?:https?:\/\/)?(?:[a-z0-9-]+\.)*tiktok\.com\/)?@?([a-z0-9_.]{1,64})/i)?.[1] ||
    'unknown'
  );
}
const now = () => new Date().toISOString();
const pending = (row) => ['queued', 'running'].includes(row.outcome);
const retryable = (row) => ['failed', 'interrupted'].includes(row.outcome);

// Upstream messages can include signed URLs, subprocess output or local paths.
function safeError(error) {
  if (['storage_error: disk full', 'fetch_failed:timeout'].includes(error)) return error;
  const code = String(error).split(':')[0];
  return /^(user_not_found|secUid_not_found|[a-z_]{1,48}_(failed|error|not_installed|not_configured|not_found))$/.test(
    code,
  )
    ? code
    : 'download_failed';
}

function attempt(row, outcome, error) {
  if (row.outcome === 'queued' && outcome !== 'interrupted') row.startedAt = now();
  row.outcome = outcome;
  row.error = error ? safeError(error) : undefined;
  if (!pending(row)) row.finishedAt = now();
}

function requeue(row) {
  const { outcome, startedAt, finishedAt, queuedAt, error } = row;
  row.previous.push({ outcome, queuedAt, startedAt, finishedAt, error });
  Object.assign(row, {
    outcome: 'queued',
    queuedAt: now(),
    startedAt: null,
    finishedAt: null,
    error: undefined,
  });
}

function entry() {
  return { id: randomUUID(), queuedAt: now(), outcome: 'queued', previous: [] };
}

// The standalone server supplies sqliteStore. Embedded routers may supply the
// same interface, or keep their previous process-local lifetime.
function createDownloadHistory(store) {
  const runs = new Map();
  const transaction = (fn) => (store ? store.transaction(fn) : fn());
  function save(run) {
    if (!store) return runs.set(run.importJobId, run);
    const profiles = run.profiles.map(({ items: _items, ...profile }) => profile);
    store.set(RUNS, { ...run, profiles }, run.importJobId);
  }
  function saveItem(run, item) {
    store?.set('download-items-' + run.importJobId, item, item.id);
  }
  function find(id) {
    if (!store) return runs.get(id);
    const run = store.get(RUNS, id);
    if (!run) return null;
    const profiles = new Map(run.profiles.map((p) => [p.id, Object.assign(p, { items: [] })]));
    for (const item of store.listAll('download-items-' + id))
      profiles.get(item.profileId).items.push(item);
    for (const p of run.profiles) p.items.sort((a, b) => a.position - b.position);
    return run;
  }
  function headers() {
    return (store ? store.listAll(RUNS) : [...runs.values()]).sort(
      (a, b) => b.startedAt.localeCompare(a.startedAt) || b.sequence - a.sequence,
    );
  }
  function prune() {
    const cutoff = new Date(Date.now() - RETENTION_MS).toISOString();
    const expired = headers().filter((run) => run.finishedAt && run.finishedAt < cutoff);
    if (!expired.length) return;
    transaction(() => {
      for (const { importJobId } of expired) {
        if (!store) {
          runs.delete(importJobId);
          continue;
        }
        store.remove('download-items-' + importJobId);
        store.remove(RUNS, importJobId);
      }
    });
  }
  function begin(trigger, usernames, limit, quality, importJobId = randomUUID()) {
    prune();
    const run = {
      trigger,
      requested: usernames.length ? handle(usernames[0]) : null,
      importJobId,
      startedAt: now(),
      sequence: Math.max(-1, ...headers().map((r) => r.sequence)) + 1,
      limit,
      quality,
      profiles: usernames.map((username) => ({
        ...entry(),
        username: handle(username),
        items: [],
      })),
    };
    save(run);
    return run;
  }
  function startProfile(run, profile) {
    attempt(profile, 'running');
    save(run);
  }
  function queue(run, profile, videos) {
    profile.items = videos.map(({ id, url }, position) => ({
      ...entry(),
      profileId: profile.id,
      position,
      videoId: String(id),
      type: url?.includes('/photo/') ? 'photo' : 'video',
    }));
    transaction(() => {
      for (const item of profile.items) saveItem(run, item);
      save(run);
    });
  }
  function update(run, item, outcome, error, reason) {
    attempt(item, outcome, error);
    item.reason = reason;
    saveItem(run, item);
  }
  function complete(run, profile, error) {
    const count = (status) => profile.items.filter((item) => item.outcome === status).length;
    profile.downloaded = count('downloaded');
    profile.skipped = count('skipped');
    const listingInterrupted = !profile.items.length && !error && profile.outcome === 'queued';
    profile.failed = count('failed') + count('interrupted') + (error || listingInterrupted ? 1 : 0);
    const interrupted = count('interrupted') || listingInterrupted;
    attempt(
      profile,
      interrupted ? 'interrupted' : profile.failed ? 'failed' : 'synced',
      error || profile.items.find((item) => item.error)?.error,
    );
    save(run);
  }
  function finish(run) {
    transaction(() => {
      for (const profile of run.profiles.filter(pending)) {
        for (const item of profile.items.filter(pending)) update(run, item, 'interrupted');
        if (!profile.items.length) profile.outcome = 'queued';
        complete(run, profile);
      }
      run.finishedAt = now();
      save(run);
    });
  }
  // Rollcall has one writer per data directory. History itself never resumes
  // network work on startup: unfinished runs are marked interrupted, and only
  // profileScheduler resumes its own queued jobs, after its startup delay.
  for (const run of headers()) if (!run.finishedAt) finish(find(run.importJobId));
  prune();

  function retries(run, id) {
    return run.profiles.flatMap((profile) => {
      if (!retryable(profile)) return [];
      const items = profile.items.filter((item) => retryable(item) && (!id || id === item.id));
      return items.length || (!profile.items.length && (!id || id === profile.id))
        ? [{ profile, items }]
        : [];
    });
  }
  function restart(run, rows) {
    transaction(() => {
      run.finishedAt = null;
      for (const { profile, items } of rows) {
        requeue(profile);
        for (const item of items) {
          requeue(item);
          saveItem(run, item);
        }
      }
      save(run);
    });
  }
  function summary(run) {
    const count = (key) => run.profiles.reduce((sum, p) => sum + (p[key] || 0), 0);
    const favorites = run.trigger === 'favorites';
    const errors = run.profiles.filter(retryable).map((p) => {
      const message = p.error || 'interrupted';
      return favorites ? `${p.name || '@' + p.username}: ${message}` : message;
    });
    return {
      trigger: run.trigger,
      importJobId: run.importJobId,
      startedAt: run.startedAt,
      finishedAt: run.finishedAt,
      username: favorites ? `${run.profiles.length} favorite(s)` : run.requested,
      downloaded: count('downloaded'),
      skipped: count('skipped'),
      failed: count('failed'),
      ok: !errors.length,
      error: errors.join('; ') || undefined,
    };
  }
  function workspace({ run, profile, outcome, offset }) {
    const stats = new Map();
    const all = headers();
    for (const batch of all)
      for (const p of batch.profiles) {
        const key = p.username.toLowerCase();
        if (!stats.has(key))
          stats.set(key, {
            username: p.username,
            lastSuccessAt: null,
            consecutiveFailures: 0,
            attempts: [],
          });
        const stat = stats.get(key);
        stat.attempts.push(...p.previous, { outcome: p.outcome, finishedAt: p.finishedAt });
      }
    for (const stat of stats.values()) {
      for (const a of stat.attempts
        .filter((a) => a.finishedAt)
        .sort((a, b) => b.finishedAt.localeCompare(a.finishedAt))) {
        if (a.outcome === 'synced') {
          stat.lastSuccessAt = a.finishedAt;
          break;
        }
        stat.consecutiveFailures++;
      }
      delete stat.attempts;
    }
    const rows = [];
    const start = Math.max(0, Number.parseInt(offset, 10) || 0);
    let matched = 0;
    for (const batch of all) {
      if (run && batch.importJobId !== run) continue;
      if (
        profile &&
        !batch.profiles.some((p) => p.username.toLowerCase() === profile.toLowerCase())
      )
        continue;
      for (const p of find(batch.importJobId).profiles) {
        if (profile && p.username.toLowerCase() !== profile.toLowerCase()) continue;
        for (const item of p.items.length ? p.items : [p]) {
          if (outcome && item.outcome !== outcome) continue;
          if (matched++ < start) continue;
          rows.push({
            id: item.id,
            username: p.username,
            videoId: item.videoId,
            importJobId: batch.importJobId,
            outcome: item.outcome,
            queuedAt: item.queuedAt,
            startedAt: item.startedAt,
            finishedAt: item.finishedAt,
            reason: item.reason,
            error: item.error,
            previous: item.previous,
          });
          if (rows.length > 50) break;
        }
        if (rows.length > 50) break;
      }
      if (rows.length > 50) break;
    }
    return {
      rows: rows.slice(0, 50),
      more: rows.length > 50,
      profiles: [...stats.values()],
      runs: all.map(summary),
    };
  }
  return {
    begin,
    queue,
    update,
    complete,
    finish,
    find,
    retries,
    restart,
    startProfile,
    workspace,
    recent: () =>
      headers()
        .filter((r) => r.finishedAt)
        .slice(0, 20)
        .map(summary),
  };
}
module.exports = { createDownloadHistory };
