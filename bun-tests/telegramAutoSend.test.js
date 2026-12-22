import { describe, expect, test } from 'bun:test';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createTelegramAutoSend } = require('../lib/telegramAutoSend');

// Per-person auto-send (RC-115): handle matches only, never the Vault, new files only.
function setup({ connected = true, vaultedPeople = [], vaultedUrls = [], enqueue } = {}) {
  const data = new Map();
  const queued = [];
  const logs = [];
  const people = { '@alice': 'alice', '@bob': 'bob', '@vee': 'vee' };
  const autoSend = createTelegramAutoSend({
    store: {
      get: (ns, id) => data.get(`${ns}:${id}`),
      set: (ns, value, id) => data.set(`${ns}:${id}`, value),
      remove: (ns, id) => data.delete(`${ns}:${id}`),
    },
    uploads: {
      enqueue:
        enqueue ||
        ((urls) => {
          queued.push(urls);
          return { status: 'queued' };
        }),
    },
    connected: () => connected,
    personExists: (id) => Object.values(people).includes(id),
    personVaulted: (id) => vaultedPeople.includes(id),
    personIdsForHandles: (handles) => [
      ...new Set(handles.map((handle) => people[handle.toLowerCase()]).filter(Boolean)),
    ],
    handlesFor: (file) => [file.sourceHandle].filter(Boolean),
    isVaulted: (url) => vaultedUrls.includes(url),
    log: (entry) => logs.push(entry),
  });
  return { autoSend, queued, logs, data };
}

const post = (handle, ...names) =>
  names.map((name) => ({ url: `/media-files/${name}`, type: 'image', sourceHandle: handle }));

describe('telegram auto-send', () => {
  test('is off until a person opts in, and sends nothing already there', () => {
    const { autoSend, queued, data } = setup();
    expect(autoSend.setting('alice')).toEqual({ enabled: false, vaulted: false });
    autoSend.onDownloaded(post('@alice', 'a1.jpg'));
    expect(queued).toEqual([]);
    expect(autoSend.set('alice', true)).toEqual({ enabled: true, vaulted: false });
    // Switching it on queues nothing by itself.
    expect(queued).toEqual([]);
    expect([...data.keys()]).toEqual(['telegram-auto-send:alice']);
  });

  test("queues an opted-in person's new download as one job", () => {
    const { autoSend, queued } = setup();
    autoSend.set('alice', true);
    autoSend.onDownloaded(post('@Alice', 'a1.jpg', 'a2.jpg'));
    autoSend.onDownloaded(post('@bob', 'b1.jpg'));
    expect(queued).toEqual([['/media-files/a1.jpg', '/media-files/a2.jpg']]);
  });

  test('switching it off stops sending', () => {
    const { autoSend, queued } = setup();
    autoSend.set('alice', true);
    autoSend.set('alice', false);
    autoSend.onDownloaded(post('@alice', 'a1.jpg'));
    expect(queued).toEqual([]);
    expect(autoSend.setting('alice').enabled).toBe(false);
  });

  test('never opts in a vaulted person and skips Vault files', () => {
    const { autoSend, queued, logs } = setup({
      vaultedPeople: ['vee'],
      vaultedUrls: ['/media-files/a2.jpg'],
    });
    expect(() => autoSend.set('vee', true)).toThrow('PERSON_VAULTED');
    expect(autoSend.set('vee', false)).toEqual({ enabled: false, vaulted: true });
    autoSend.set('alice', true);
    autoSend.onDownloaded(post('@alice', 'a1.jpg', 'a2.jpg'));
    expect(queued).toEqual([['/media-files/a1.jpg']]);
    expect(logs).toContainEqual({ event: 'telegram.autoSendSkippedVault', count: 1 });
  });

  test('waits for nothing and logs when Telegram is not connected', () => {
    const { autoSend, queued, logs } = setup({ connected: false });
    autoSend.set('alice', true);
    autoSend.onDownloaded(post('@alice', 'a1.jpg'));
    expect(queued).toEqual([]);
    expect(logs).toContainEqual({ event: 'telegram.autoSendNotConnected', count: 1 });
  });

  test('a failing enqueue never reaches the download', () => {
    const { autoSend, logs } = setup({
      enqueue: () => {
        throw Object.assign(new Error('x'), { code: 'TELEGRAM_NOT_CONNECTED' });
      },
    });
    autoSend.set('alice', true);
    expect(() => autoSend.onDownloaded(post('@alice', 'a1.jpg'))).not.toThrow();
    expect(logs).toContainEqual({
      event: 'telegram.autoSendFailed',
      code: 'TELEGRAM_NOT_CONNECTED',
    });
    expect(() => autoSend.onDownloaded(null)).not.toThrow();
  });

  test('refuses unknown people and non-boolean values', () => {
    const { autoSend } = setup();
    expect(() => autoSend.setting('nobody')).toThrow('NOT_FOUND');
    expect(() => autoSend.set('nobody', true)).toThrow('NOT_FOUND');
    expect(() => autoSend.set('alice', 'yes')).toThrow('AUTO_SEND_INVALID');
  });
});
