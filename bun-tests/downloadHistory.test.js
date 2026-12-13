import { test, expect } from 'bun:test';
import { createRequire } from 'node:module';
import { setTimeout } from 'node:timers';
const require = createRequire(import.meta.url);

const store = require('../lib/sqliteStore');
const { createDownloadHistory } = require('../lib/downloadHistory');

test('restart interrupts only unfinished work and preserves earlier attempts and queued profiles', () => {
  const history = createDownloadHistory(store);
  const run = history.begin('favorites', ['alice', 'bob'], 10, 'hd');
  const profile = run.profiles[0];
  history.startProfile(run, profile);
  history.queue(run, profile, [{ id: '11' }, { id: '22' }, { id: '33' }, { id: '44' }]);
  history.update(run, profile.items[0], 'downloaded');
  history.update(run, profile.items[1], 'failed', 'storage_error: /private/path?token=secret');
  history.update(run, profile.items[2], 'running');
  const restarted = createDownloadHistory(store);
  const recovered = restarted.find(run.importJobId);
  expect(recovered.profiles[0].items.map((item) => item.outcome)).toEqual([
    'downloaded',
    'failed',
    'interrupted',
    'interrupted',
  ]);
  expect(recovered.profiles[1].outcome).toBe('interrupted');
  expect(JSON.stringify(recovered)).not.toContain('secret');
  expect(recovered.finishedAt).toBeTruthy();
  expect(restarted.retries(recovered).map((row) => row.items.length)).toEqual([3, 0]);
});

test('reports file growth during a transfer and clears the meter on completion', async () => {
  const { measureTransfer } = require('../lib/downloadSpeed');
  const progress = {};
  const meter = measureTransfer(progress);
  try {
    meter.watch(import.meta.path);
    await new Promise((resolve) => setTimeout(resolve, 650));
    expect(progress.bytesPerSecond).toBeGreaterThan(0);
  } finally {
    meter.stop();
  }
  expect(progress.bytesPerSecond).toBe(0);
});

test('the workspace filters older runs beyond the compact history and pages attempts', () => {
  const history = createDownloadHistory();
  const original = history.begin('manual', ['alice'], 51);
  const profile = original.profiles[0];
  history.startProfile(original, profile);
  history.queue(
    original,
    profile,
    Array.from({ length: 51 }, (_, id) => ({ id })),
  );
  for (const item of profile.items) history.update(original, item, 'skipped', null, 'duplicate');
  history.complete(original, profile);
  history.finish(original);
  for (let i = 0; i < 20; i++) {
    const run = history.begin('manual', ['bob'], 1);
    history.startProfile(run, run.profiles[0]);
    history.complete(run, run.profiles[0], 'fetch_failed');
    history.finish(run);
  }
  expect(history.recent().some((r) => r.importJobId === original.importJobId)).toBe(false);
  const filters = { profile: 'ALICE', run: original.importJobId, outcome: 'skipped' };
  const page = history.workspace(filters);
  expect(page.more).toBe(true);
  expect(page.rows).toHaveLength(50);
  expect(page.profiles.find((p) => p.username === 'bob').consecutiveFailures).toBe(20);
  expect(history.workspace({ ...filters, offset: 50 }).rows.map((r) => r.videoId)).toEqual(['50']);
  expect(history.workspace({ ...filters, profile: 'bob' }).rows).toHaveLength(0);
});

test('stopping one concurrent transfer preserves the other transfer speed', async () => {
  const { measureTransfer } = require('../lib/downloadSpeed');
  const progress = {};
  const first = measureTransfer(progress);
  const second = measureTransfer(progress);
  try {
    first.watch(import.meta.path);
    second.watch(import.meta.path);
    await new Promise((resolve) => setTimeout(resolve, 650));
    const total = progress.bytesPerSecond;
    first.stop();
    expect(progress.bytesPerSecond).toBeGreaterThan(0);
    expect(progress.bytesPerSecond).toBeLessThan(total);
  } finally {
    first.stop();
    second.stop();
  }
  expect(progress.bytesPerSecond).toBe(0);
});

test('records the TikTok handle for every profile URL form a retry may re-list', () => {
  const history = createDownloadHistory();
  const inputs = [
    'https://m.tiktok.com/@alice',
    'tiktok.com/@alice',
    'www.tiktok.com/@alice/video/123',
    'https://www.tiktok.com/@alice?lang=en',
    '@alice',
    ' alice ',
  ];
  const run = history.begin('profile', inputs, 10);
  expect(run.requested).toBe('alice');
  expect(run.profiles.map((profile) => profile.username)).toEqual(inputs.map(() => 'alice'));
});

test('keeps 90 days of finished runs and deletes older runs with their items', () => {
  const old = new Date(Date.now() - 91 * 86400000).toISOString();
  const memory = createDownloadHistory();
  const stale = memory.begin('profile', ['old'], 5);
  memory.finish(stale);
  stale.finishedAt = old;
  const kept = memory.begin('profile', ['recent'], 5);
  memory.finish(kept);
  memory.begin('profile', ['next'], 5);
  expect(memory.find(stale.importJobId)).toBeUndefined();
  expect(memory.find(kept.importJobId)).toBeTruthy();

  const history = createDownloadHistory(store);
  const run = history.begin('profile', ['retention'], 5);
  history.queue(run, run.profiles[0], [{ id: '91' }]);
  history.finish(run);
  const fresh = history.begin('profile', ['retention'], 5);
  history.finish(fresh);
  store.set(
    'download-runs',
    { ...store.get('download-runs', run.importJobId), finishedAt: old },
    run.importJobId,
  );
  const restarted = createDownloadHistory(store);
  expect(restarted.find(run.importJobId)).toBeNull();
  expect(store.listAll('download-items-' + run.importJobId)).toEqual([]);
  // Pruning shrinks the run count, so a count-based sequence would repeat one.
  expect(restarted.begin('profile', ['retention'], 5).sequence).toBeGreaterThan(fresh.sequence);
});
