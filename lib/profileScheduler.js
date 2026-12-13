'use strict';

const { randomUUID } = require('node:crypto');

function validDay(day) {
  return (
    typeof day === 'string' &&
    /^\d{4}-\d{2}-\d{2}$/.test(day) &&
    Number.isFinite(Date.parse(day)) &&
    new Date(day).toISOString().startsWith(day)
  );
}

function selectPosts(videos, { from, to }) {
  const posts = new Map();
  for (const video of videos) {
    const id = String(video.id);
    if (!/^\d+$/.test(id)) throw Error('invalid_post_id');
    // Flat yt-dlp playlists may omit timestamps. TikTok IDs encode seconds in the high 32 bits.
    const time = (Number(video.createTime) || Number(BigInt(id) >> 32n)) * 1000;
    if ((from && time < Date.parse(from)) || (to && time >= Date.parse(to) + 86400000)) continue;
    posts.set(id, { id, ...(video.url ? { url: video.url } : {}) });
  }
  return [...posts.values()];
}

function throttled(result) {
  return Boolean(
    result?.retryAfter || /\b429\b|too many requests|rate.?limit/i.test(result?.error),
  );
}

// Retry-After comes from third-party providers and is saved across restarts,
// so one absurd value could otherwise block every download for years. After
// an hour a single retry asks again, which costs one request.
const MAX_BLOCK_MS = 3600000;
// A monitor check can fall back to the paid tikwmapi listing when yt-dlp fails,
// so checks are at most hourly (about 96 paid calls a day per profile at worst).
const MIN_MONITOR_MINUTES = 60;
// Scheduled work starts this long after boot, so a crash-looping process can't
// hit the providers on every restart.
const STARTUP_DELAY_MS = 300000;

function scheduleAfterStartup(
  tick,
  { delayMs = STARTUP_DELAY_MS, intervalMs = 2000, timers = globalThis } = {},
) {
  let interval;
  const startup = timers.setTimeout(() => {
    interval = timers.setInterval(tick, intervalMs);
    interval.unref?.();
  }, delayMs);
  startup.unref?.();
  return () => {
    timers.clearTimeout(startup);
    timers.clearInterval(interval);
  };
}

function createProfileScheduler({ store, record, maxLimit, now = Date.now }) {
  const key = 'profile-scheduler';
  const state = store.get(key) ?? {
    jobs: [],
    monitors: [],
    limits: { concurrency: 1, kib: 0 },
    blockedUntil: 0,
  };
  // Never execute a command whose checkpoint was rejected. Restart from
  // the last durable state once storage has been repaired.
  let storageFailed = false;
  function save() {
    if (storageFailed) throw Error('Scheduler storage unavailable');
    try {
      store.set(key, state);
    } catch {
      storageFailed = true;
      if (active) active.status = 'paused';
      throw Error('Scheduler storage unavailable');
    }
  }
  state.blockedUntil = Math.min(state.blockedUntil, now() + MAX_BLOCK_MS);
  for (const m of state.monitors) m.minutes = Math.max(m.minutes, MIN_MONITOR_MINUTES);
  let active;
  // Set while a manual or cron download waits for the running job to stop
  // between posts. Kept in memory so a crash never leaves a job stuck.
  let yielding = false;
  for (const job of state.jobs) if (job.status === 'running') job.status = 'queued';
  function view() {
    return { ...state, maxLimit, jobs: state.jobs.map(({ pending: _pending, ...job }) => job) };
  }
  function enqueue(username, trigger, options = {}) {
    if (state.jobs.some((j) => j.username === username)) throw Error('Profile already queued');
    state.jobs.push({
      username,
      id: randomUUID(),
      trigger,
      status: 'queued',
      startedAt: new Date(now()).toISOString(),
      downloaded: 0,
      skipped: 0,
      total: 0,
      attempts: 0,
      retryAt: 0,
      ...options,
    });
  }
  function finish(job, error) {
    const monitor = state.monitors.find((m) => m.username === job.username);
    const result = {
      trigger: job.trigger,
      username: job.username,
      importJobId: job.id,
      startedAt: job.startedAt,
      finishedAt: new Date(now()).toISOString(),
      downloaded: job.downloaded,
      skipped: job.skipped,
      failed: error ? 1 : 0,
      ok: !error,
      error,
    };
    if (monitor && job.trigger === 'monitor') {
      monitor.lastResult = result;
      monitor.nextRun = now() + monitor.minutes * 60000;
    }
    state.jobs = state.jobs.filter((j) => j !== job);
    record?.(result);
  }
  function command({
    action,
    username,
    from = '',
    to = '',
    limit = maxLimit,
    minutes,
    concurrency,
    kib,
    id,
  }) {
    if (['monitor', 'backfill', 'disable'].includes(action)) {
      if (typeof username !== 'string' || !/^@?[a-z0-9_.]{1,32}$/i.test(username.trim()))
        throw Error('Invalid username');
      username = username.trim().replace(/^@/, '').toLowerCase();
      const monitor = state.monitors.find((m) => m.username === username);
      if (action === 'monitor') {
        if (!Number.isInteger(minutes) || minutes < MIN_MONITOR_MINUTES || minutes > 43200)
          throw Error(`Choose ${MIN_MONITOR_MINUTES} to 43200 minutes`);
        if (monitor) Object.assign(monitor, { minutes, nextRun: now() + minutes * 60000 });
        else state.monitors.push({ username, minutes, nextRun: now() });
      } else if (action === 'disable') {
        state.monitors = state.monitors.filter((m) => m !== monitor);
        const job = state.jobs.find((j) => j.username === username && j.trigger === 'monitor');
        if (job) cancel(job);
      } else {
        if (
          (from !== '' && !validDay(from)) ||
          (to !== '' && !validDay(to)) ||
          (from && to && from > to)
        )
          throw Error('Invalid date range');
        if (!Number.isInteger(limit) || limit < 1 || limit > maxLimit)
          throw Error('Invalid listing limit');
        enqueue(username, 'backfill', { from, to, limit });
      }
    } else if (action === 'limits') {
      if (
        !Number.isInteger(concurrency) ||
        concurrency < 1 ||
        concurrency > 4 ||
        !Number.isInteger(kib) ||
        kib < 0 ||
        kib > 1048576
      )
        throw Error('Invalid transfer limits');
      state.limits = { concurrency, kib };
    } else {
      const job = state.jobs.find((j) => j.id === id);
      if (!job) throw Error('Unknown job');
      if (action === 'cancel') cancel(job);
      else if (action === 'pause' && job.status !== 'cancelling') job.status = 'paused';
      else if (action === 'resume' && ['paused', 'failed'].includes(job.status)) {
        job.status = 'queued';
        delete job.error;
        job.attempts = 0;
        job.retryAt = 0;
      } else throw Error('Invalid action');
    }
    save();
  }
  function cancel(job) {
    if (active === job) job.status = 'cancelling';
    else finish(job, 'cancelled');
  }
  function backoff(result) {
    if (!throttled(result)) return;
    const retry = result.retryAfter;
    const until = Number.isFinite(Number(retry)) ? now() + Number(retry) * 1000 : Date.parse(retry);
    state.blockedUntil = Math.min(
      Math.max(state.blockedUntil, now() + 60000, until || 0),
      now() + MAX_BLOCK_MS,
    );
    save();
  }
  // Lets a manual or cron download take the shared lock without waiting for
  // a whole backfill: workers stop after their in-flight posts and the job
  // goes back to the queue with its remaining posts, costing no attempt.
  function yieldActive() {
    if (active?.status !== 'running') return false;
    yielding = true;
    return true;
  }
  // A confirmed profile relink (lib/profileRecovery.js) moves the old handle's
  // monitor to the new handle, or drops it when the new handle already has one.
  // Queued backfills are left alone: the user asked for those explicitly.
  function relinkMonitor(from, to) {
    const name = (handle) => String(handle).trim().replace(/^@/, '').toLowerCase();
    [from, to] = [name(from), name(to)];
    const monitor = state.monitors.find((m) => m.username === from);
    if (!monitor || from === to) return false;
    const job = state.jobs.find((j) => j.username === from && j.trigger === 'monitor');
    if (job) cancel(job);
    if (state.monitors.some((m) => m.username === to))
      state.monitors = state.monitors.filter((m) => m !== monitor);
    else Object.assign(monitor, { username: to, nextRun: now() });
    save();
    return true;
  }
  async function tick(run) {
    if (storageFailed || active || state.blockedUntil > now()) return;
    for (const m of state.monitors) {
      if (m.nextRun <= now() && !state.jobs.some((j) => j.username === m.username)) {
        enqueue(m.username, 'monitor', { limit: 20 });
        save();
      }
    }
    const job = state.jobs.find(
      (j) => j.status === 'cancelling' || (j.status === 'queued' && j.retryAt <= now()),
    );
    if (!job) return;
    if (job.status === 'cancelling') {
      finish(job, 'cancelled');
      save();
      return;
    }
    active = job;
    job.status = 'running';
    function checkpoint(id, result) {
      if (result?.ok) {
        job.pending = job.pending.filter((post) => post.id !== id);
        if (result.skipped) job.skipped++;
        else job.downloaded++;
      }
      save();
    }
    try {
      const task = run(job, checkpoint);
      if (!task) {
        job.status = 'queued';
        return;
      }
      const result = await task;
      if (job.status === 'cancelling') finish(job, 'cancelled');
      else if (job.status !== 'paused') {
        if (yielding && !result?.error && job.pending?.length) job.status = 'queued';
        else if (result?.error || job.pending?.length) {
          backoff(result);
          job.attempts++;
          job.error = throttled(result) ? 'Rate limited' : 'Download failed';
          if (job.attempts >= 4) {
            if (job.trigger === 'monitor') finish(job, job.error);
            else job.status = 'failed';
          } else {
            job.status = 'queued';
            job.retryAt = Math.max(state.blockedUntil, now() + 15000 * 2 ** (job.attempts - 1));
          }
        } else finish(job);
      }
      save();
    } finally {
      active = null;
      yielding = false;
    }
  }
  return {
    command,
    view,
    tick,
    backoff,
    yieldActive,
    relinkMonitor,
    get yielding() {
      return yielding;
    },
    get storageFailed() {
      return storageFailed;
    },
    get blocked() {
      return state.blockedUntil > now();
    },
    get limits() {
      return state.limits;
    },
  };
}
module.exports = { createProfileScheduler, scheduleAfterStartup, selectPosts, throttled };
