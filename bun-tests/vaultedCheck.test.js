// Whether a file or person is in the Vault is answered from memory (RC-210), and
// must never be answered from what the Vault was before the last change.
import { afterAll, beforeEach, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'rollcall-vaulted-check-'));
process.env.ROLLCALL_DATA_DIR = data;
process.env.ROLLCALL_MEDIA_DIR = data;
const store = require('../lib/sqliteStore');
const vaultStore = require('../lib/vaultStore');
const { isVaulted, isPersonVaulted, vaultedFiles } = vaultStore;

const add = (name) =>
  vaultStore.createItem({
    storageName: name,
    originalName: name,
    type: 'image',
    size: 1,
    sha256: name,
  });

beforeEach(() => store.remove('vault'));
afterAll(() => {
  store.close();
  fs.rmSync(data, { recursive: true, force: true });
});

test('adding, releasing and removing a file count at once', () => {
  expect(isVaulted('a.jpg')).toBe(false);
  const { id } = add('a.jpg');
  expect([isVaulted('a.jpg'), isVaulted('b.jpg'), vaultedFiles().has('a.jpg')]).toEqual([
    true,
    false,
    true,
  ]);
  vaultStore.releaseFiles(['a.jpg']);
  expect([isVaulted('a.jpg'), vaultedFiles().has('a.jpg')]).toEqual([false, false]);
  add('a.jpg');
  expect(isVaulted('a.jpg')).toBe(true);
  vaultStore.removeItem(id);
  expect(isVaulted('a.jpg')).toBe(false);
});

test('a person counts at once, and a name every object has is not a person', () => {
  expect([isPersonVaulted('p'), isPersonVaulted('constructor')]).toEqual([false, false]);
  store.set('vault', { version: 1, items: {}, people: { p: { id: 'p', name: 'P' } } });
  expect(isPersonVaulted('p')).toBe(true);
  store.remove('vault');
  expect(isPersonVaulted('p')).toBe(false);
});

test('a change by another process counts at once', () => {
  const { id } = add('a.jpg');
  expect([isVaulted('a.jpg'), isVaulted('b.jpg')]).toEqual([true, false]);
  const vault = store.get('vault');
  vault.items[id].storageName = 'b.jpg';
  const other = new Database(store.DB_FILE);
  other
    .prepare("UPDATE json_store SET value = ? WHERE namespace = 'vault'")
    .run(JSON.stringify(vault));
  other.close();
  expect([isVaulted('a.jpg'), isVaulted('b.jpg')]).toEqual([false, true]);
});

test('a change that is undone is not remembered', () => {
  add('a.jpg');
  expect(() =>
    store.transaction(() => {
      vaultStore.releaseFiles(['a.jpg']);
      expect(isVaulted('a.jpg')).toBe(false);
      throw new Error('undone');
    }),
  ).toThrow('undone');
  expect([isVaulted('a.jpg'), vaultedFiles().has('a.jpg')]).toEqual([true, true]);
});
