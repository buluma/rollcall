import { test, expect, afterAll } from 'bun:test';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
const require = createRequire(import.meta.url);
const dir = mkdtempSync(join(tmpdir(), 'rollcall-following-'));
process.env.ROLLCALL_DATA_DIR = dir;
const store = require('../lib/sqliteStore');
const { createFollowingHistory } = require('../lib/followingHistory');
const history = createFollowingHistory(store);
afterAll(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});
const alice = { uniqueId: 'Alice', uid: '1', secUid: 'a' };
const bob = { uniqueId: 'Bob', uid: '2' };
const sync = (owner, at, users, extra = {}) =>
  history.record(
    owner,
    {
      users,
      source: 'TikWM',
      ownerUid: '11',
      total: users.length,
      hasMore: false,
      ...extra,
    },
    at,
  );

test('stores owner-specific observations, verified renames and multiple follow periods', () => {
  expect(sync('@Owner', 1, [alice]).events).toEqual([]);
  sync('other', 2, [bob]);
  sync('owner', 3, [{ uniqueId: 'Ann', secUid: 'a' }, bob]);
  sync('owner', 4, [{ uniqueId: 'Ann', uid: '1' }, bob]);
  sync('owner', 5, [bob]);
  const snapshot = sync('owner', 6, [bob, { uniqueId: 'Ann', uid: '1' }]);
  expect(snapshot.events.map((e) => e.type)).toEqual(['rename', 'follow', 'unfollow', 'refollow']);
  expect(snapshot.events[0]).toMatchObject({ from: 'Alice', handle: 'Ann', at: 3 });
  expect(snapshot.users[1]).toMatchObject({ firstSeen: 1, lastSeen: 6, unfollowedAt: null });
  const restarted = createFollowingHistory(store);
  expect(restarted.read('OWNER')).toEqual(snapshot);
  expect(restarted.read('other').users.map((u) => u.uniqueId)).toEqual(['Bob']);
});

test('retains unseen accounts across partial, capped, incomplete and out-of-order results', () => {
  sync('pages', 1, [alice, bob]);
  for (const [i, extra] of [
    { hasMore: true },
    { total: 3 },
    { total: undefined },
    { capped: true },
  ].entries()) {
    const result = sync('pages', i + 2, [alice], extra);
    expect(result.complete).toBe(false);
    expect(result.users).toHaveLength(2);
    expect(result.events).toEqual([]);
  }
  expect(sync('pages', 3, []).users).toHaveLength(2);
  expect(sync('pages', 6, [alice, bob]).events).toEqual([]);
  expect(sync('pages', 7, [], { ownerUid: '22' }).events).toEqual([]);
});

test('handle reuse is not a rename and undated exports cannot prove an unfollow', () => {
  sync('reuse', 1, [alice]);
  const result = sync('reuse', 2, [{ uniqueId: 'Alice', uid: '3' }]);
  expect(result.users[0].firstSeen).toBe(2);
  expect(result.events.map((e) => e.type).sort()).toEqual(['follow', 'unfollow']);
  const file = { source: 'Export', ownerUid: undefined, exportTime: 3 };
  expect(sync('file', 4, [{ uniqueId: 'Jo' }], file).events).toEqual([]);
  const next = sync('file', 6, [{ uniqueId: 'Jane' }], { ...file, exportTime: 5 });
  expect(next.events.map((e) => e.type)).toEqual(['follow']);
  expect(sync('file', 7, [bob], file)).toEqual(next);
});

test('a larger initial page discovers existing accounts without manufacturing follows', () => {
  sync('expand', 1, [alice], { hasMore: true, total: 2 });
  expect(sync('expand', 2, [alice, bob]).events).toEqual([]);
  expect(sync('expand', 3, [alice, bob, { uid: '4', uniqueId: 'Dee' }]).events[0]).toMatchObject({
    type: 'follow',
    handle: 'Dee',
  });
});

test('conflicting identifiers never merge two profiles or trigger removal', () => {
  sync('conflict', 1, [alice, { ...bob, secUid: 'b' }]);
  const result = sync('conflict', 2, [{ uid: '1', secUid: 'b', uniqueId: 'Ann' }]);
  expect(result.complete).toBe(false);
  expect(result.events).toEqual([]);
  expect(result.users.map((row) => row.uniqueId)).toEqual(['Alice', 'Bob']);
});
