import { test, expect } from 'bun:test';
import {
  createProfileScheduler,
  scheduleAfterStartup,
  selectPosts,
} from '../lib/profileScheduler.js';

function fixture() {
  let snapshot,
    now = 100000,
    scheduler;
  const history = [];
  const restart = () =>
    (scheduler = createProfileScheduler({
      store: {
        get: () => globalThis.structuredClone(snapshot),
        set: (_, value) => {
          snapshot = globalThis.structuredClone(value);
        },
      },
      now: () => now,
      record: (entry) => history.push(entry),
      maxLimit: 300,
    }));
  restart();
  return {
    get queue() {
      return scheduler;
    },
    restart,
    history,
    advance: (ms) => {
      now += ms;
    },
  };
}

test('inclusive UTC days, flat playlist IDs and repeated page boundaries', () => {
  const start = Date.parse('2025-03-01') / 1000;
  const id = String(BigInt(start) << 32n);
  expect(
    selectPosts(
      [
        { id: '1', createTime: start - 1 },
        { id },
        { id },
        { id: '3', createTime: start + 86399 },
        { id: '4', createTime: start + 86400 },
      ],
      { from: '2025-03-01', to: '2025-03-01' },
    ),
  ).toEqual([{ id }, { id: '3' }]);
});
test('checkpoint survives a crash mid-page and pause survives restart', async () => {
  const f = fixture();
  f.queue.command({ action: 'backfill', username: '@Alice' });
  const { id } = f.queue.view().jobs[0];
  const running = f.queue.tick(async (job, checkpoint) => {
    job.pending = [{ id: '1' }, { id: '2' }];
    job.total = 2;
    checkpoint('1', { ok: true });
    return new Promise(() => {});
  });
  expect(running).toBeDefined();
  f.restart();
  await f.queue.tick(async (job) => {
    expect(job.pending).toEqual([{ id: '2' }]);
    f.queue.command({ action: 'pause', id });
  });
  f.restart();
  await f.queue.tick(() => {
    throw Error('paused job ran');
  });
  expect(f.queue.view().jobs[0].status).toBe('paused');
  f.queue.command({ action: 'resume', id });
  await f.queue.tick(async (job, checkpoint) => {
    checkpoint('2', { ok: true });
  });
  expect(f.history[0]).toMatchObject({ importJobId: id, downloaded: 2, ok: true });
});
test('monitor defers to busy manual work, respects persistent Retry-After and records last result', async () => {
  const f = fixture();
  f.queue.command({ action: 'monitor', username: 'Alice', minutes: 60 });
  await f.queue.tick(() => null);
  expect(f.queue.view().jobs[0].status).toBe('queued');
  await f.queue.tick(async () => ({ error: 'HTTP 429', retryAfter: '120' }));
  f.restart();
  f.advance(119999);
  let calls = 0;
  await f.queue.tick(async () => {
    calls++;
  });
  expect(calls).toBe(0);
  f.advance(1);
  await f.queue.tick(async (job) => {
    job.pending = [];
  });
  expect(f.queue.view().monitors[0]).toMatchObject({ lastResult: { ok: true }, nextRun: 3820000 });
  f.queue.command({ action: 'disable', username: 'alice' });
  expect(f.queue.view().monitors).toHaveLength(0);
});
test('rejects invalid settings, duplicate work and impossible dates, cancellation is terminal', async () => {
  const f = fixture();
  for (const command of [
    { action: 'limits', concurrency: 10, kib: 1 },
    { action: 'monitor', username: 'a', minutes: 0 },
    { action: 'backfill', username: 'a', from: '2025-02-30' },
  ])
    expect(() => f.queue.command(command)).toThrow();
  f.queue.command({ action: 'backfill', username: 'a' });
  expect(() => f.queue.command({ action: 'backfill', username: 'A' })).toThrow();
  const { id } = f.queue.view().jobs[0];
  f.queue.command({ action: 'cancel', id });
  f.restart();
  expect(f.queue.view().jobs).toHaveLength(0);
  expect(f.history[0].error).toBe('cancelled');
});

test('out-of-order completion retries only gaps, with bounded retries and explicit resume', async () => {
  const f = fixture();
  f.queue.command({ action: 'backfill', username: 'alice' });
  const { id } = f.queue.view().jobs[0];
  await f.queue.tick(async (job, checkpoint) => {
    job.pending = [{ id: '1' }, { id: '2' }, { id: '3' }];
    checkpoint('3', { ok: true });
    checkpoint('2', { ok: false });
    checkpoint('1', { ok: true, skipped: true });
    return { error: 'network' };
  });
  for (const wait of [15000, 30000, 60000]) {
    f.restart();
    f.advance(wait);
    await f.queue.tick(async (job) => {
      expect(job.pending).toEqual([{ id: '2' }]);
      return { error: 'network' };
    });
  }
  expect(f.queue.view().jobs[0].status).toBe('failed');
  f.queue.command({ action: 'resume', id });
  await f.queue.tick(async (_, checkpoint) => {
    checkpoint('2', { ok: true });
  });
  expect(f.history).toHaveLength(1);
  expect(f.history[0]).toMatchObject({ downloaded: 2, skipped: 1, ok: true });
});

test('cancel while running survives a restart without reissuing the listing', async () => {
  const f = fixture();
  f.queue.command({ action: 'backfill', username: 'bob' });
  void f.queue.tick(async (job) => {
    f.queue.command({ action: 'cancel', id: job.id });
    return new Promise(() => {});
  });
  f.restart();
  await f.queue.tick(() => {
    throw Error('cancelled job ran');
  });
  expect(f.history[0]).toMatchObject({ error: 'cancelled', ok: false });
  expect(f.queue.view().jobs).toHaveLength(0);
});

test('a rejected SQLite write cannot start unconfirmed work', async () => {
  const queue = createProfileScheduler({
    store: {
      get: () => null,
      set: () => {
        throw Error('disk full');
      },
    },
    maxLimit: 300,
    record: () => {},
  });
  expect(() => queue.command({ action: 'backfill', username: 'alice' })).toThrow();
  let called = false;
  await queue.tick(() => {
    called = true;
    return null;
  });
  expect(called).toBe(false);
});

test('caps Retry-After at one hour, including a block saved before the cap', async () => {
  const f = fixture();
  f.queue.command({ action: 'backfill', username: 'alice' });
  await f.queue.tick(async () => ({ error: 'HTTP 429', retryAfter: '99999999' }));
  expect(f.queue.view().blockedUntil).toBe(100000 + 3600000);
  f.queue.backoff({ error: 'rate_limited', retryAfter: 'Fri, 31 Dec 2100 23:59:59 GMT' });
  expect(f.queue.view().blockedUntil).toBe(100000 + 3600000);
  f.advance(3600000);
  expect(f.queue.blocked).toBe(false);

  const saved = createProfileScheduler({
    store: { get: () => ({ jobs: [], monitors: [], limits: {}, blockedUntil: 4102444799000 }) },
    now: () => 100000,
    maxLimit: 300,
  });
  expect(saved.view().blockedUntil).toBe(100000 + 3600000);
});

test('monitors check at most hourly, and saved shorter intervals are raised', () => {
  const f = fixture();
  expect(() => f.queue.command({ action: 'monitor', username: 'a', minutes: 59 })).toThrow(
    'Choose 60 to 43200 minutes',
  );
  const saved = createProfileScheduler({
    store: {
      get: () => ({
        jobs: [],
        monitors: [{ username: 'a', minutes: 5, nextRun: 0 }],
        limits: {},
        blockedUntil: 0,
      }),
    },
    now: () => 100000,
    maxLimit: 300,
  });
  expect(saved.view().monitors[0].minutes).toBe(60);
});

test('waits out the startup delay before ticking and stops cleanly', () => {
  const started = [];
  const cleared = [];
  const timers = {
    setTimeout: (fn, ms) => {
      const handle = { kind: 'startup', fn, ms, unref() {} };
      started.push(handle);
      return handle;
    },
    setInterval: (fn, ms) => {
      const handle = { kind: 'poll', fn, ms, unref() {} };
      started.push(handle);
      return handle;
    },
    clearTimeout: (handle) => cleared.push(handle),
    clearInterval: (handle) => cleared.push(handle),
  };
  const tick = () => {};
  const stop = scheduleAfterStartup(tick, { timers });
  // A crash-looping process never reaches the providers: nothing polls yet.
  expect(started.map(({ kind, ms }) => [kind, ms])).toEqual([['startup', 300000]]);
  started[0].fn();
  expect(started[1]).toMatchObject({ kind: 'poll', ms: 2000, fn: tick });
  stop();
  expect(cleared).toEqual([started[0], started[1]]);
});

test('a relink moves a monitor to the new handle, or drops it when one already exists', () => {
  const f = fixture();
  f.queue.command({ action: 'monitor', username: 'old', minutes: 120 });
  f.queue.command({ action: 'monitor', username: 'taken', minutes: 60 });
  expect(f.queue.relinkMonitor('@Old', '@Next')).toBe(true);
  expect(f.queue.view().monitors.map((m) => [m.username, m.minutes])).toEqual([
    ['next', 120],
    ['taken', 60],
  ]);
  expect(f.queue.relinkMonitor('@next', '@taken')).toBe(true);
  expect(f.queue.view().monitors.map((m) => m.username)).toEqual(['taken']);
  expect(f.queue.relinkMonitor('@nobody', '@else')).toBe(false);
  f.restart();
  expect(f.queue.view().monitors.map((m) => m.username)).toEqual(['taken']);
});
