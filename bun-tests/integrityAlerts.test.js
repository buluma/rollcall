/* global Response, URL */
import { serve } from 'bun';
import { test, expect, afterAll, beforeEach, spyOn } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'rollcall-integrity-alerts-'));
const root = path.join(data, 'media');
process.env.ROLLCALL_DATA_DIR = data;
process.env.ROLLCALL_MEDIA_DIR = root;
const store = require('../lib/sqliteStore');
const logger = require('../lib/logger');
const { createIntegrity } = require('../lib/mediaIntegrity');
const { createIntegrityAlerts } = require('../lib/integrityAlerts');

const received = [];
let status = 200;
const ntfy = serve({
  port: 0,
  hostname: '127.0.0.1',
  async fetch(request) {
    received.push({
      method: request.method,
      path: new URL(request.url).pathname,
      title: request.headers.get('title'),
      priority: request.headers.get('priority'),
      body: await request.text(),
    });
    return new Response('{}', { status });
  },
});
const topic = `http://127.0.0.1:${ntfy.port}/rollcall-test`;

function report(fields = {}) {
  return { report: { missing: [], offline: [], unreadable: [], ...fields } };
}

beforeEach(() => {
  received.length = 0;
  status = 200;
  store.remove('integrity-alerted');
});
afterAll(() => {
  ntfy.stop(true);
  store.close();
  fs.rmSync(data, { recursive: true, force: true });
});

test('is off without a URL and refuses a malformed one', () => {
  expect(createIntegrityAlerts(null)).toBeNull();
  for (const url of ['heimdal-alerts', 'ftp://ntfy.example/topic', 'https://ntfy.example'])
    expect(() => createIntegrityAlerts(url)).toThrow('ROLLCALL_NTFY_URL');
});

test('alerts once for newly missing files, with counts but no file names', async () => {
  const alerts = createIntegrityAlerts(topic);
  await alerts(report({ missing: ['private/secret-a.mp4', 'private/secret-b.mp4'] }));
  expect(received).toEqual([
    {
      method: 'POST',
      path: '/rollcall-test',
      title: 'Rollcall: media files missing',
      priority: 'high',
      body: '2 media files are newly missing (2 missing in total). Open Maintenance in Rollcall for the list.',
    },
  ]);
  // The baseline is stored, so a restarted server does not repeat the alert.
  await createIntegrityAlerts(topic)(
    report({ missing: ['private/secret-a.mp4', 'private/secret-b.mp4'] }),
  );
  expect(received).toHaveLength(1);
});

test('stays quiet when files come back, and alerts when one is lost while another returns', async () => {
  const alerts = createIntegrityAlerts(topic);
  await alerts(report({ missing: ['a.jpg', 'b.jpg'] }));
  await alerts(report({ missing: ['a.jpg'] }));
  expect(received).toHaveLength(1);
  await alerts(report({ missing: ['c.jpg'] }));
  expect(received[1].body).toStartWith('1 media file is newly missing (1 missing in total).');
  await alerts(report({ missing: ['b.jpg', 'c.jpg'] }));
  expect(received[2].body).toStartWith('1 media file is newly missing (2 missing in total).');
});

test('an alert that could not be delivered is sent again after the next check', async () => {
  const warn = spyOn(logger, 'warn').mockImplementation(() => {});
  try {
    const alerts = createIntegrityAlerts(topic);
    status = 503;
    await alerts(report({ missing: ['a.jpg'] }));
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).not.toContain('rollcall-test');
    status = 200;
    await alerts(report({ missing: ['a.jpg'] }));
    await alerts(report({ missing: ['a.jpg'] }));
    expect(received).toHaveLength(2);
  } finally {
    warn.mockRestore();
  }
});

test('alerts for storage it cannot read and does not repeat known losses once it is back', async () => {
  const alerts = createIntegrityAlerts(topic);
  await alerts(report({ missing: ['disk/a.jpg'] }));
  await alerts(report({ offline: ['disk'], unreadable: ['locked'] }));
  expect(received[1]).toMatchObject({
    title: 'Rollcall: media storage unreadable',
    body: '2 folders or files could not be read, so nothing in them was checked. Open Maintenance in Rollcall for the list.',
  });
  await alerts(report({ offline: ['disk'], unreadable: ['locked'] }));
  await alerts(report({ missing: ['disk/a.jpg'] }));
  expect(received).toHaveLength(2);
});

test('a finished check reports to the hook, a failed one says so and a cancelled one is silent', async () => {
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, 'here.jpg'), 'here');
  const inventory = () => [{ storageName: 'here.jpg' }, { storageName: 'gone.jpg' }];
  const job = createIntegrity(root, inventory, createIntegrityAlerts(topic));
  await job.start(false);
  expect(received.map((alert) => alert.title)).toEqual(['Rollcall: media files missing']);

  const cancelled = job.start(false);
  job.cancel();
  await cancelled;
  expect(received).toHaveLength(1);

  const error = spyOn(logger, 'error').mockImplementation(() => {});
  try {
    const broken = createIntegrity(
      root,
      () => {
        throw new Error('disk I/O error at /private/path');
      },
      createIntegrityAlerts(topic),
    );
    await broken.start(false);
    expect(broken.status()).toMatchObject({ running: false, state: 'failed' });
    expect(received[1]).toMatchObject({
      title: 'Rollcall: media check failed',
      body: "The media integrity check stopped with an error, so missing files would go unnoticed. See Rollcall's log.",
    });
  } finally {
    error.mockRestore();
  }
});

test('an alert that throws does not break the check', async () => {
  const warn = spyOn(logger, 'warn').mockImplementation(() => {});
  try {
    const job = createIntegrity(
      root,
      () => [],
      async () => {
        throw new Error('storage blocked');
      },
    );
    await job.start(false);
    expect(job.status()).toMatchObject({ running: false, state: 'complete' });
    expect(warn).toHaveBeenCalledTimes(1);
  } finally {
    warn.mockRestore();
  }
});
