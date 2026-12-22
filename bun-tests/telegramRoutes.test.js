/* global Request */
import { describe, expect, it } from 'bun:test';
import { createRequire } from 'node:module';
import express from 'express';

const require = createRequire(import.meta.url);
const request = require('../tests/helpers/nativeFetchRequest');
const { createTelegramRoutes } = require('../lib/telegramRoutes');
const { createBunRouter } = require('../lib/bunRouter');

function failure(status, code, details) {
  return Object.assign(new Error(code), { status, code, publicError: true, details });
}

function app(options) {
  const server = express();
  server.use(express.json());
  server.use('/api/telegram', createTelegramRoutes(options));
  return server;
}

function fakes() {
  const calls = [];
  const account = {
    status: () => 'disconnected',
    delivery: () => null,
    qr: () => null,
    takeError: () => null,
    beginQr: async () => ({
      status: 'qrWaiting',
      qr: { url: 'tg://login?token=abc', expiresAt: 1 },
    }),
    resend: async () => ({
      status: 'codeSent',
      delivery: { via: 'sms', length: 5, emailPattern: null, next: null },
    }),
    begin: async (phone) => {
      calls.push(['begin', phone]);
      return { status: 'codeSent' };
    },
    code: async () => {
      throw failure(429, 'TELEGRAM_FLOOD_WAIT', { seconds: 30 });
    },
    password: async () => ({ status: 'connected' }),
    cancel: async () => ({ status: 'disconnected' }),
    disconnect: async () => ({ status: 'disconnected', loggedOut: true }),
  };
  const uploads = {
    recent: () => [{ id: 'job-1', status: 'done' }],
    enqueue: (urls, requestKey) => {
      calls.push(['enqueue', urls, requestKey]);
      return { id: 'job-2', status: 'queued', total: urls.length };
    },
    job: (id) => (id === 'job-2' ? { id, status: 'queued' } : undefined),
  };
  return { account, uploads, calls };
}

describe('telegram routes', () => {
  it('reports the feature off and 404s every other route when unconfigured', async () => {
    const server = app({});
    expect((await request(server).get('/api/telegram/status')).body).toEqual({
      configured: false,
    });
    const res = await request(server)
      .post('/api/telegram/send')
      .send({ urls: ['/media-files/a.jpg'] });
    expect(res.status).toBe(404);
  });

  it('runs the sign-in steps and returns stable error codes', async () => {
    const { account, uploads, calls } = fakes();
    const server = app({ account, uploads });
    const status = await request(server).get('/api/telegram/status');
    expect(status.body).toEqual({
      configured: true,
      account: 'disconnected',
      delivery: null,
      qr: null,
      error: null,
      destination: 'Saved Messages',
      vaultLocked: false,
      jobs: [{ id: 'job-1', status: 'done' }],
    });
    const begin = await request(server)
      .post('/api/telegram/sign-in')
      .send({ phone: '+254700000000' });
    expect(begin.body).toEqual({ status: 'codeSent' });
    expect(calls).toContainEqual(['begin', '+254700000000']);
    const code = await request(server).post('/api/telegram/sign-in/code').send({ code: '12345' });
    expect(code.status).toBe(429);
    expect(code.body).toEqual({
      error: 'TELEGRAM_FLOOD_WAIT',
      code: 'TELEGRAM_FLOOD_WAIT',
      seconds: 30,
    });
    const qr = await request(server).post('/api/telegram/sign-in/qr').send({});
    expect(qr.body).toEqual({
      status: 'qrWaiting',
      qr: { url: 'tg://login?token=abc', expiresAt: 1 },
    });
    const resend = await request(server).post('/api/telegram/sign-in/resend').send({});
    expect(resend.body.delivery.via).toBe('sms');
    const disconnect = await request(server).post('/api/telegram/disconnect').send({});
    expect(disconnect.body).toEqual({ status: 'disconnected', loggedOut: true });
  });

  it('hides internal errors', async () => {
    const { account, uploads } = fakes();
    account.cancel = async () => {
      throw new Error('raw GramJS detail');
    };
    const res = await request(app({ account, uploads }))
      .post('/api/telegram/sign-in/cancel')
      .send({});
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: 'internal server error' });
  });

  it('queues a send and reads its job back', async () => {
    const { account, uploads, calls } = fakes();
    const server = app({ account, uploads });
    const res = await request(server)
      .post('/api/telegram/send')
      .send({ urls: ['/media-files/a.jpg'], requestKey: 'key-12345' });
    expect(res.body).toEqual({ id: 'job-2', status: 'queued', total: 1 });
    expect(calls).toContainEqual(['enqueue', ['/media-files/a.jpg'], 'key-12345']);
    expect((await request(server).get('/api/telegram/jobs/job-2')).body.status).toBe('queued');
    expect((await request(server).get('/api/telegram/jobs/nope')).status).toBe(404);
  });

  it('a locked Vault blocks sending and hides the job list', async () => {
    const { account, uploads, calls } = fakes();
    const server = app({ account, uploads, vaultLocked: () => true });
    const res = await request(server)
      .post('/api/telegram/send')
      .send({ urls: ['/media-files/a.jpg'] });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('VAULT_LOCKED');
    expect(calls.some(([name]) => name === 'enqueue')).toBe(false);
    expect((await request(server).get('/api/telegram/status')).body).toMatchObject({
      vaultLocked: true,
      jobs: [],
    });
    expect((await request(server).get('/api/telegram/jobs/job-2')).status).toBe(403);
  });

  it('reads and sets per-person auto-send, refusing Vault people', async () => {
    const { account, uploads } = fakes();
    const settings = { alice: false };
    const autoSend = {
      vaulted: (id) => id === 'vee',
      setting: (id) => ({ enabled: settings[id], vaulted: false }),
      set: (id, value) => {
        if (id === 'vee') throw failure(409, 'PERSON_VAULTED');
        settings[id] = value;
        return { enabled: value, vaulted: false };
      },
    };
    const server = app({ account, uploads, autoSend });
    expect((await request(server).get('/api/telegram/persons/alice/auto-send')).body).toEqual({
      enabled: false,
      vaulted: false,
    });
    const on = await request(server)
      .put('/api/telegram/persons/alice/auto-send')
      .send({ enabled: true });
    expect(on.body).toEqual({ enabled: true, vaulted: false });
    const vaulted = await request(server)
      .put('/api/telegram/persons/vee/auto-send')
      .send({ enabled: true });
    expect(vaulted.status).toBe(409);
    expect(vaulted.body.code).toBe('PERSON_VAULTED');
    expect(
      (await request(app({ account, uploads })).get('/api/telegram/persons/alice/auto-send'))
        .status,
    ).toBe(404);
    // A locked Vault hides a vaulted person here as on their person page.
    const locked = app({ account, uploads, autoSend, vaultLocked: () => true });
    expect((await request(locked).get('/api/telegram/persons/vee/auto-send')).status).toBe(403);
    expect(
      (await request(locked).put('/api/telegram/persons/vee/auto-send').send({ enabled: false }))
        .status,
    ).toBe(403);
    expect((await request(locked).get('/api/telegram/persons/alice/auto-send')).status).toBe(200);
  });

  it('lists the chats to post to and picks one per person (RC-118)', async () => {
    const { account, uploads } = fakes();
    const refreshes = [];
    uploads.chats = async ({ refresh }) => {
      refreshes.push(refresh);
      return { chats: [{ id: 'me', title: 'Saved Messages', kind: 'saved' }], fetchedAt: 5 };
    };
    const picked = [];
    const autoSend = {
      vaulted: (id) => id === 'vee',
      setting: () => ({}),
      set: () => ({}),
      setDestination: async (id, destination) => {
        picked.push([id, destination]);
        return { enabled: true, destination, destinationTitle: 'Clips' };
      },
    };
    const server = app({ account, uploads, autoSend });
    const list = await request(server).get('/api/telegram/chats');
    expect(list.body).toEqual({
      chats: [{ id: 'me', title: 'Saved Messages', kind: 'saved' }],
      fetchedAt: 5,
      defaultDestination: 'Saved Messages',
    });
    await request(server).get('/api/telegram/chats?refresh=1');
    expect(refreshes).toEqual([false, true]);
    const pick = await request(server)
      .put('/api/telegram/persons/alice/auto-send/destination')
      .send({ destination: '-1001' });
    expect(pick.body).toMatchObject({ destination: '-1001', destinationTitle: 'Clips' });
    await request(server)
      .put('/api/telegram/persons/alice/auto-send/destination')
      .send({ destination: null });
    await request(server).put('/api/telegram/persons/alice/auto-send/destination').send({});
    expect(picked).toEqual([
      ['alice', '-1001'],
      ['alice', null],
      ['alice', undefined],
    ]);
    const locked = app({ account, uploads, autoSend, vaultLocked: () => true });
    expect(
      (
        await request(locked)
          .put('/api/telegram/persons/vee/auto-send/destination')
          .send({ destination: null })
      ).status,
    ).toBe(403);
    expect((await request(app({})).get('/api/telegram/chats')).status).toBe(404);
  });

  it('works on the Bun router too', async () => {
    const { account, uploads } = fakes();
    const router = createTelegramRoutes({ account, uploads, routerFactory: createBunRouter });
    const response = await router.dispatch(
      new Request('http://localhost/api/telegram/send', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ urls: ['/media-files/a.jpg'] }),
      }),
      null,
      '/api/telegram',
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ id: 'job-2', status: 'queued' });
  });
});
