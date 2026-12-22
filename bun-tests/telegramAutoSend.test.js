/* global structuredClone */
import { describe, expect, test } from 'bun:test';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createTelegramAutoSend, PENDING_TTL_MS } = require('../lib/telegramAutoSend');

// Per-person auto-send (RC-115): handle matches only, never the Vault, new
// files only, and nothing goes out before indexing has run Vault capture.
// vaultHasPeople defaults to true, so posts wait for indexing unless a test says otherwise.
function setup({ connected = true, enqueue, vaultHasPeople = true, chats } = {}) {
  const data = new Map();
  const queued = [];
  const logs = [];
  const vaultedPeople = new Set();
  const vaultedUrls = new Set();
  const people = { '@alice': 'alice', '@bob': 'bob', '@vee': 'vee' };
  let clock = 1_000_000;
  const autoSend = createTelegramAutoSend({
    store: {
      get: (ns, id) => data.get(`${ns}:${id}`),
      set: (ns, value, id) => data.set(`${ns}:${id}`, structuredClone(value)),
      remove: (ns, id) => data.delete(`${ns}:${id}`),
      listAll: (ns) =>
        [...data.entries()].filter(([key]) => key.startsWith(`${ns}:`)).map(([, v]) => v),
    },
    uploads: {
      enqueue:
        enqueue ||
        ((urls, key, options) => {
          queued.push({ urls, options });
          return { status: 'queued' };
        }),
    },
    connected: () => connected,
    personExists: (id) => Object.values(people).includes(id),
    personVaulted: (id) => vaultedPeople.has(id),
    personIdsForHandles: (handles) => [
      ...new Set(handles.map((handle) => people[handle.toLowerCase()]).filter(Boolean)),
    ],
    handlesFor: (file) => [file.sourceHandle].filter(Boolean),
    isVaulted: (url) => vaultedUrls.has(url),
    vaultHasPeople: () => vaultHasPeople,
    findChat: async (id) =>
      (
        chats || [
          { id: 'me', title: 'Saved Messages' },
          { id: '-1001', title: 'Clips' },
        ]
      ).find((chat) => chat.id === id),
    log: (entry) => logs.push(entry),
    now: () => clock,
  });
  const tick = (ms) => {
    clock += ms;
  };
  return { autoSend, queued, logs, data, vaultedPeople, vaultedUrls, tick };
}

const post = (handle, ...names) =>
  names.map((name) => ({ url: `/media-files/${name}`, type: 'image', sourceHandle: handle }));
const urls = (...names) => names.map((name) => `/media-files/${name}`);

describe('telegram auto-send', () => {
  test('is off until a person opts in, and sends nothing already there', () => {
    const { autoSend, queued, data } = setup();
    expect(autoSend.setting('alice')).toEqual({
      enabled: false,
      vaulted: false,
      destination: null,
      destinationTitle: null,
    });
    autoSend.onDownloaded(post('@alice', 'a1.jpg'));
    autoSend.onIndexed(urls('a1.jpg'));
    expect(queued).toEqual([]);
    expect(autoSend.set('alice', true)).toEqual({
      enabled: true,
      vaulted: false,
      destination: null,
      destinationTitle: null,
    });
    expect(queued).toEqual([]);
    expect([...data.keys()]).toEqual(['telegram-auto-send:alice']);
  });

  test('waits until the post is indexed, then queues it as one automatic job', () => {
    const { autoSend, queued } = setup();
    autoSend.set('alice', true);
    autoSend.onDownloaded(post('@Alice', 'a1.jpg', 'a2.jpg'));
    autoSend.onDownloaded(post('@bob', 'b1.jpg'));
    expect(queued).toEqual([]);
    autoSend.onIndexed(urls('a1.jpg', 'b1.jpg'));
    expect(queued).toEqual([]);
    autoSend.onIndexed(urls('a2.jpg'));
    expect(queued).toEqual([{ urls: urls('a1.jpg', 'a2.jpg'), options: { auto: true } }]);
    autoSend.onIndexed(urls('a1.jpg', 'a2.jpg'));
    expect(queued).toHaveLength(1);
  });

  test('with nobody in the Vault a post goes straight away', () => {
    const { autoSend, queued, data } = setup({ vaultHasPeople: false });
    autoSend.set('alice', true);
    autoSend.onDownloaded(post('@alice', 'a1.jpg', 'a2.jpg'));
    expect(queued).toEqual([{ urls: urls('a1.jpg', 'a2.jpg'), options: { auto: true } }]);
    expect([...data.keys()].some((key) => key.startsWith('telegram-auto-pending'))).toBe(false);
    autoSend.onIndexed(urls('a1.jpg', 'a2.jpg'));
    expect(queued).toHaveLength(1);
  });

  test('at startup, posts still waiting go out when nobody is in the Vault', () => {
    const waiting = setup();
    waiting.autoSend.set('alice', true);
    waiting.autoSend.onDownloaded(post('@alice', 'a1.jpg'));
    waiting.autoSend.start();
    // People in the Vault: they keep waiting for indexing.
    expect(waiting.queued).toEqual([]);

    const { autoSend, queued, data } = setup({ vaultHasPeople: false });
    for (const [key, value] of waiting.data) data.set(key, value);
    autoSend.start();
    expect(queued).toEqual([{ urls: urls('a1.jpg'), options: { auto: true } }]);
    expect([...data.keys()].some((key) => key.startsWith('telegram-auto-pending'))).toBe(false);
  });

  test('switching it off stops sending', () => {
    const { autoSend, queued } = setup();
    autoSend.set('alice', true);
    autoSend.set('alice', false);
    autoSend.onDownloaded(post('@alice', 'a1.jpg'));
    autoSend.onIndexed(urls('a1.jpg'));
    expect(queued).toEqual([]);
    expect(autoSend.setting('alice').enabled).toBe(false);
  });

  test('never opts in a vaulted person', () => {
    const { autoSend, vaultedPeople } = setup();
    vaultedPeople.add('vee');
    expect(() => autoSend.set('vee', true)).toThrow('PERSON_VAULTED');
    expect(autoSend.set('vee', false)).toEqual({
      enabled: false,
      vaulted: true,
      destination: null,
      destinationTitle: null,
    });
    expect(autoSend.vaulted('vee')).toBe(true);
    expect(autoSend.vaulted('alice')).toBe(false);
  });

  test('skips files that indexing moved into the Vault', () => {
    const { autoSend, queued, logs, vaultedUrls } = setup();
    autoSend.set('alice', true);
    autoSend.onDownloaded(post('@alice', 'a1.jpg', 'a2.jpg'));
    // A vaulted person's face was found in a2 while indexing.
    vaultedUrls.add('/media-files/a2.jpg');
    autoSend.onIndexed(urls('a1.jpg', 'a2.jpg'));
    expect(queued).toEqual([{ urls: urls('a1.jpg'), options: { auto: true } }]);
    expect(logs).toContainEqual({ event: 'telegram.autoSendSkippedVault', count: 1 });
  });

  test('sends nothing for a person moved to the Vault after opting in', () => {
    const { autoSend, queued, vaultedPeople } = setup();
    autoSend.set('alice', true);
    autoSend.onDownloaded(post('@alice', 'a1.jpg'));
    vaultedPeople.add('alice');
    autoSend.onIndexed(urls('a1.jpg'));
    expect(queued).toEqual([]);
  });

  test('logs instead of queueing when Telegram is not connected', () => {
    const { autoSend, queued, logs, data } = setup({ connected: false });
    autoSend.set('alice', true);
    autoSend.onDownloaded(post('@alice', 'a1.jpg'));
    autoSend.onIndexed(urls('a1.jpg'));
    expect(queued).toEqual([]);
    expect(logs).toContainEqual({ event: 'telegram.autoSendNotConnected', count: 1 });
    expect([...data.keys()].some((key) => key.startsWith('telegram-auto-pending'))).toBe(false);
  });

  test('drops pending posts left from a run that never indexed them', () => {
    const { autoSend, logs, data, tick } = setup();
    autoSend.set('alice', true);
    autoSend.onDownloaded(post('@alice', 'old.jpg'));
    tick(PENDING_TTL_MS + 1);
    autoSend.onDownloaded(post('@alice', 'new.jpg'));
    autoSend.start();
    expect([...data.keys()].filter((key) => key.startsWith('telegram-auto-pending'))).toEqual([
      'telegram-auto-pending:/media-files/new.jpg',
    ]);
    expect(logs).toContainEqual({ event: 'telegram.autoSendDroppedStale', count: 1 });
  });

  test('a failure never reaches the download or the indexing queue', () => {
    const { autoSend, logs } = setup({
      enqueue: () => {
        throw Object.assign(new Error('x'), { code: 'NOT_FOUND' });
      },
    });
    autoSend.set('alice', true);
    autoSend.onDownloaded(post('@alice', 'a1.jpg'));
    expect(() => autoSend.onIndexed(urls('a1.jpg'))).not.toThrow();
    expect(logs).toContainEqual({ event: 'telegram.autoSendFailed', code: 'NOT_FOUND' });
    expect(() => autoSend.onDownloaded(null)).not.toThrow();
    expect(() => autoSend.onIndexed(null)).not.toThrow();
  });

  test('sends to the chat picked for the person, kept until it is switched off (RC-118)', async () => {
    const { autoSend, queued } = setup({ vaultHasPeople: false });
    await expect(autoSend.setDestination('alice', '-1001')).rejects.toThrow('AUTO_SEND_OFF');
    autoSend.set('alice', true);
    expect(await autoSend.setDestination('alice', '-1001')).toEqual({
      enabled: true,
      vaulted: false,
      destination: '-1001',
      destinationTitle: 'Clips',
    });
    autoSend.onDownloaded(post('@alice', 'a1.jpg'));
    expect(queued).toEqual([
      { urls: urls('a1.jpg'), options: { auto: true, destination: '-1001' } },
    ]);
    // Switching it on again keeps the picked chat.
    expect(autoSend.set('alice', true).destination).toBe('-1001');
    expect((await autoSend.setDestination('alice', null)).destination).toBe(null);
    autoSend.onDownloaded(post('@alice', 'a2.jpg'));
    expect(queued[1]).toEqual({ urls: urls('a2.jpg'), options: { auto: true } });
    await autoSend.setDestination('alice', '-1001');
    autoSend.set('alice', false);
    autoSend.set('alice', true);
    expect(autoSend.setting('alice').destination).toBe(null);
  });

  test('refuses a chat the account cannot post to, and a vaulted person (RC-118)', async () => {
    const { autoSend, vaultedPeople } = setup();
    autoSend.set('alice', true);
    await expect(autoSend.setDestination('alice', '-1999')).rejects.toThrow(
      'TELEGRAM_DESTINATION_INVALID',
    );
    await expect(autoSend.setDestination('alice', 42)).rejects.toThrow(
      'TELEGRAM_DESTINATION_INVALID',
    );
    await expect(autoSend.setDestination('nobody', '-1001')).rejects.toThrow('NOT_FOUND');
    vaultedPeople.add('alice');
    await expect(autoSend.setDestination('alice', '-1001')).rejects.toThrow('PERSON_VAULTED');
  });

  test('a post of two opted-in people goes to the first one with a chat picked', async () => {
    const { autoSend, queued } = setup({ vaultHasPeople: false });
    autoSend.set('alice', true);
    autoSend.set('bob', true);
    await autoSend.setDestination('bob', '-1001');
    autoSend.onDownloaded([...post('@alice', 'ab.jpg'), ...post('@bob', 'ab.jpg')]);
    expect(queued).toEqual([
      { urls: urls('ab.jpg'), options: { auto: true, destination: '-1001' } },
    ]);
  });

  test('refuses unknown people and non-boolean values', () => {
    const { autoSend } = setup();
    expect(() => autoSend.setting('nobody')).toThrow('NOT_FOUND');
    expect(() => autoSend.set('nobody', true)).toThrow('NOT_FOUND');
    expect(() => autoSend.set('alice', 'yes')).toThrow('AUTO_SEND_INVALID');
  });
});
