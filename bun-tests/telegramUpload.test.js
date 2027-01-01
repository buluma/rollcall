/* global Buffer, structuredClone */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setImmediate, setTimeout as sleepFor } from 'node:timers/promises';

const require = createRequire(import.meta.url);
const telegram = require('../lib/telegramUpload');

const API_ID = '12345';
const API_HASH = 'a'.repeat(32);
const SECRET = 'session-secret';
const config = { apiId: 12345, apiHash: API_HASH, destination: 'me' };

function box(type, ...parts) {
  const body = Buffer.concat(parts);
  const header = Buffer.alloc(8);
  header.writeUInt32BE(body.length + 8, 0);
  header.write(type, 4, 'latin1');
  return Buffer.concat([header, body]);
}

// A minimal MP4: ftyp, a moov with a 7 s, 720x1280 track, and mdat in the given order.
function mp4({ faststart = true } = {}) {
  const mvhd = Buffer.alloc(100);
  mvhd.writeUInt32BE(1000, 12);
  mvhd.writeUInt32BE(7000, 16);
  const tkhd = Buffer.alloc(84);
  tkhd.writeUInt32BE(720 * 65536, 76);
  tkhd.writeUInt32BE(1280 * 65536, 80);
  const moov = box('moov', box('mvhd', mvhd), box('trak', box('tkhd', tkhd)));
  const ftyp = box('ftyp', Buffer.from('isom0000'));
  const mdat = box('mdat', Buffer.alloc(64, 1));
  return Buffer.concat(faststart ? [ftyp, moov, mdat] : [ftyp, mdat, moov]);
}

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(32)]);
const WEBP = Buffer.concat([Buffer.from('RIFF0000WEBP'), Buffer.alloc(32)]);

function memoryStore() {
  const data = new Map();
  const key = (namespace, id) => `${namespace}\u0000${id}`;
  return {
    data,
    get: (namespace, id = 'default') => structuredClone(data.get(key(namespace, id))),
    set: (namespace, value, id = 'default') => data.set(key(namespace, id), structuredClone(value)),
    remove: (namespace, id) => data.delete(key(namespace, id)),
    listAll: (namespace) =>
      [...data.entries()]
        .filter(([k]) => k.startsWith(namespace + '\u0000'))
        .map(([, v]) => structuredClone(v)),
  };
}

function rpcError(errorMessage, extra = {}) {
  return Object.assign(new Error(errorMessage), { errorMessage, ...extra });
}

describe('telegramConfig', () => {
  test('is off when neither credential is set', () => {
    expect(telegram.telegramConfig({})).toBeUndefined();
  });

  test('defaults to Saved Messages and requires the session secret', () => {
    const env = {
      ROLLCALL_TELEGRAM_API_ID: API_ID,
      ROLLCALL_TELEGRAM_API_HASH: API_HASH.toUpperCase(),
      ROLLCALL_SESSION_SECRET: SECRET,
    };
    expect(telegram.telegramConfig(env)).toEqual(config);
    expect(() => telegram.telegramConfig({ ...env, ROLLCALL_SESSION_SECRET: '' })).toThrow(
      /ROLLCALL_SESSION_SECRET/,
    );
  });

  test('refuses half or malformed configuration', () => {
    const base = { ROLLCALL_SESSION_SECRET: SECRET };
    expect(() => telegram.telegramConfig({ ...base, ROLLCALL_TELEGRAM_API_ID: API_ID })).toThrow(
      /set together/,
    );
    expect(() =>
      telegram.telegramConfig({
        ...base,
        ROLLCALL_TELEGRAM_API_ID: 'abc',
        ROLLCALL_TELEGRAM_API_HASH: API_HASH,
      }),
    ).toThrow(/api_id/);
    expect(() =>
      telegram.telegramConfig({
        ...base,
        ROLLCALL_TELEGRAM_API_ID: API_ID,
        ROLLCALL_TELEGRAM_API_HASH: API_HASH,
        ROLLCALL_TELEGRAM_DESTINATION: 'not a chat',
      }),
    ).toThrow(/DESTINATION/);
  });
});

describe('session store', () => {
  let dir;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rollcall-tg-session-'));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  test('seals the session in a 0600 file that only the same secret opens', () => {
    const file = path.join(dir, '.telegram-session');
    const store = telegram.createSessionStore({ file, secret: SECRET });
    expect(store.exists()).toBe(false);
    store.write('1BQANOTAREALSESSION');
    expect(store.read()).toBe('1BQANOTAREALSESSION');
    expect(fs.readFileSync(file, 'utf8')).not.toContain('NOTAREALSESSION');
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(telegram.createSessionStore({ file, secret: 'rotated' }).exists()).toBe(false);
    store.remove();
    expect(fs.existsSync(file)).toBe(false);
  });
});

describe('telegramPhone', () => {
  test('normalises to + and digits and refuses anything else', () => {
    expect(telegram.telegramPhone(' +254 (700) 000-000 ')).toBe('+254700000000');
    expect(() => telegram.telegramPhone('call me')).toThrow('TELEGRAM_PHONE_INVALID');
    expect(() => telegram.telegramPhone('123')).toThrow('TELEGRAM_PHONE_INVALID');
  });
});

describe('telegramError', () => {
  test('maps GramJS errors to stable codes', () => {
    expect(telegram.telegramError(rpcError('FLOOD_WAIT_X', { seconds: 4.2 }))).toEqual({
      code: 'TELEGRAM_FLOOD_WAIT',
      retry: true,
      wait: 5,
    });
    expect(telegram.telegramError(rpcError('AUTH_KEY_DUPLICATED')).auth).toBe(true);
    expect(telegram.telegramError(rpcError('PEER_ID_INVALID')).code).toBe('TELEGRAM_DESTINATION');
    expect(telegram.telegramError(rpcError('SOMETHING_ELSE', { code: 400 })).code).toBe(
      'TELEGRAM_REJECTED',
    );
    expect(telegram.telegramError(new Error('socket hang up'))).toEqual({
      code: 'TELEGRAM_UNREACHABLE',
      retry: true,
    });
  });
});

describe('captionFor', () => {
  test('carries the person, handle and source within 1024 characters', () => {
    expect(
      telegram.captionFor({
        personName: 'Jane',
        handle: 'jane.doe',
        sourceUrl: 'https://www.tiktok.com/@jane.doe/video/1',
      }),
    ).toBe('Jane (@jane.doe)\nhttps://www.tiktok.com/@jane.doe/video/1');
    expect(telegram.captionFor({ personName: 'jane.doe', handle: 'jane.doe' })).toBe('@jane.doe');
    expect(telegram.captionFor({ fileName: 'upload.jpg' })).toBe('upload.jpg');
    const long = telegram.captionFor({ personName: 'x'.repeat(2000), handle: 'h' });
    expect(long.length).toBe(1024);
    expect(long.endsWith('…')).toBe(true);
  });
});

describe('mp4Info', () => {
  let dir;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rollcall-tg-mp4-'));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  test('reads the player size and whether moov comes first', async () => {
    const fast = path.join(dir, 'fast.mp4');
    const slow = path.join(dir, 'slow.mp4');
    fs.writeFileSync(fast, mp4());
    fs.writeFileSync(slow, mp4({ faststart: false }));
    expect(await telegram.mp4Info(fast)).toEqual({
      streamable: true,
      video: { duration: 7, w: 720, h: 1280 },
    });
    expect((await telegram.mp4Info(slow)).streamable).toBe(false);
    fs.writeFileSync(path.join(dir, 'junk.mp4'), 'not a video');
    expect(await telegram.mp4Info(path.join(dir, 'junk.mp4'))).toBeUndefined();
  });
});

const APP_CODE = {
  className: 'auth.SentCode',
  phoneCodeHash: 'hash',
  type: { className: 'auth.SentCodeTypeApp', length: 5 },
  nextType: { className: 'auth.CodeTypeSms' },
};

// A GramJS client for sign-in. invoke() answers by request: `sent` for
// auth.SendCode, `resent` for auth.ResendCode, `signIn(request)` for auth.SignIn.
function signInClient({ sent = APP_CODE, resent, signIn = async () => ({}), ...overrides } = {}) {
  const calls = [];
  const client = {
    calls,
    session: { save: () => 'saved-session' },
    connect: async () => calls.push('connect'),
    invoke: async (request) => {
      calls.push(['invoke', request.className]);
      if (request.className === 'auth.SendCode') {
        calls.push(['sendCode', request.phoneNumber]);
        if (sent instanceof Error) throw sent;
        return sent;
      }
      if (request.className === 'auth.ResendCode') {
        if (resent instanceof Error) throw resent;
        return resent;
      }
      if (request.className === 'auth.SignIn') {
        calls.push(['signIn', request.phoneCode ?? null, request.emailVerification?.code ?? null]);
        return signIn(request);
      }
      return {};
    },
    signInWithPassword: async () => calls.push('password'),
    destroy: async () => calls.push('destroy'),
    ...overrides,
  };
  return client;
}

describe('createTelegramAccount', () => {
  let dir;
  let store;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rollcall-tg-account-'));
    store = telegram.createSessionStore({ file: path.join(dir, 'session'), secret: SECRET });
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  test('signs in with phone, code and 2FA password, then stores the session', async () => {
    const client = signInClient({
      signIn: async () => {
        throw rpcError('SESSION_PASSWORD_NEEDED');
      },
    });
    const account = telegram.createTelegramAccount({ config, client: () => client, store });
    expect(account.status()).toBe('disconnected');
    expect(await account.begin('+254 700 000 000')).toEqual({
      status: 'codeSent',
      delivery: { via: 'app', length: 5, emailPattern: null, next: 'sms' },
    });
    expect(client.calls).toContainEqual(['sendCode', '+254700000000']);
    expect(await account.code('12 345')).toEqual({ status: 'passwordNeeded' });
    expect(client.calls).toContainEqual(['signIn', '12345', null]);
    expect(await account.password('hunter2')).toEqual({ status: 'connected' });
    expect(store.read()).toBe('saved-session');
    await expect(account.begin('+254700000000')).rejects.toMatchObject({
      code: 'TELEGRAM_CONNECTED',
    });
  });

  test('a wrong code can be retried and an expired one restarts the flow', async () => {
    let answer = rpcError('PHONE_CODE_INVALID');
    const client = signInClient({
      signIn: async () => {
        throw answer;
      },
    });
    const account = telegram.createTelegramAccount({ config, client: () => client, store });
    await account.begin('+254700000000');
    await expect(account.code('11111')).rejects.toMatchObject({
      status: 400,
      code: 'TELEGRAM_CODE_INVALID',
    });
    expect(account.status()).toBe('codeSent');
    answer = rpcError('PHONE_CODE_EXPIRED');
    await expect(account.code('22222')).rejects.toMatchObject({ code: 'TELEGRAM_CODE_EXPIRED' });
    expect(account.status()).toBe('disconnected');
    expect(store.exists()).toBe(false);
  });

  test('a wrong 2FA password stops GramJS from asking again and can be retried', async () => {
    const client = signInClient({
      signIn: async () => {
        throw rpcError('SESSION_PASSWORD_NEEDED');
      },
      signInWithPassword: async (_credentials, params) => {
        await params.password();
        if (await params.onError(rpcError('PASSWORD_HASH_INVALID')))
          throw new Error('AUTH_USER_CANCEL');
      },
    });
    const account = telegram.createTelegramAccount({ config, client: () => client, store });
    await account.begin('+254700000000');
    await account.code('12345');
    await expect(account.password('wrong')).rejects.toMatchObject({
      code: 'TELEGRAM_PASSWORD_INVALID',
    });
    expect(account.status()).toBe('passwordNeeded');
  });

  test('a code sent by email is verified as an email code', async () => {
    const client = signInClient({
      sent: {
        phoneCodeHash: 'hash',
        type: { className: 'auth.SentCodeTypeEmailCode', emailPattern: 'o***@e***.com', length: 6 },
      },
    });
    const account = telegram.createTelegramAccount({ config, client: () => client, store });
    expect((await account.begin('+254700000000')).delivery).toEqual({
      via: 'email',
      length: 6,
      emailPattern: 'o***@e***.com',
      next: null,
    });
    expect(account.delivery().via).toBe('email');
    expect(await account.code('123456')).toEqual({ status: 'connected' });
    expect(client.calls).toContainEqual(['signIn', null, '123456']);
  });

  test('can ask Telegram to send the code another way', async () => {
    const client = signInClient({
      resent: {
        phoneCodeHash: 'hash-2',
        type: { className: 'auth.SentCodeTypeSms', length: 5 },
      },
    });
    const account = telegram.createTelegramAccount({ config, client: () => client, store });
    await account.begin('+254700000000');
    expect(await account.resend()).toEqual({
      status: 'codeSent',
      delivery: { via: 'sms', length: 5, emailPattern: null, next: null },
    });
    await account.code('54321');
    expect(store.read()).toBe('saved-session');
  });

  test('reports when no other way is left or a login email must be set up first', async () => {
    const client = signInClient({ resent: rpcError('SEND_CODE_UNAVAILABLE') });
    const account = telegram.createTelegramAccount({ config, client: () => client, store });
    await account.begin('+254700000000');
    await expect(account.resend()).rejects.toMatchObject({ code: 'TELEGRAM_NO_OTHER_METHOD' });
    expect(account.status()).toBe('codeSent');
    await account.cancel();

    const emailFirst = signInClient({
      sent: { phoneCodeHash: 'hash', type: { className: 'auth.SentCodeTypeSetUpEmailRequired' } },
    });
    const other = telegram.createTelegramAccount({ config, client: () => emailFirst, store });
    await expect(other.begin('+254700000000')).rejects.toMatchObject({
      status: 409,
      code: 'TELEGRAM_EMAIL_SETUP_REQUIRED',
    });
    expect(other.status()).toBe('disconnected');
    expect(other.delivery()).toBeNull();
  });

  test('retries the code request once when Telegram asks to restart', async () => {
    let first = true;
    const client = signInClient();
    const invoke = client.invoke;
    client.invoke = async (request) => {
      if (request.className === 'auth.SendCode' && first) {
        first = false;
        throw rpcError('AUTH_RESTART');
      }
      return invoke(request);
    };
    const account = telegram.createTelegramAccount({ config, client: () => client, store });
    expect((await account.begin('+254700000000')).status).toBe('codeSent');
  });

  // A client for QR sign-in: each auth.exportLoginToken takes the next answer
  // (an object, or an Error to throw); `scan()` delivers updateLoginToken.
  function qrClient(answers) {
    const client = signInClient();
    let handler;
    client.addEventHandler = (fn) => {
      handler = fn;
    };
    client._switchDC = async (dc) => client.calls.push(['switchDC', dc]);
    const invoke = client.invoke;
    client.invoke = async (request) => {
      if (
        request.className === 'auth.ExportLoginToken' ||
        request.className === 'auth.ImportLoginToken'
      ) {
        client.calls.push([request.className]);
        const answer = answers.shift();
        if (answer instanceof Error) throw answer;
        return answer;
      }
      return invoke(request);
    };
    client.scan = async (account) => {
      handler({ className: 'UpdateLoginToken' });
      for (let i = 0; i < 20 && account.status() === 'qrWaiting'; i++) await setImmediate();
    };
    return client;
  }
  const loginToken = () => ({
    className: 'auth.LoginToken',
    token: Buffer.from('token-bytes'),
    expires: Math.floor(Date.now() / 1000) + 30,
  });
  const loginSuccess = { className: 'auth.LoginTokenSuccess', authorization: {} };

  test('signs in by QR code once the owner scans it', async () => {
    const client = qrClient([loginToken(), loginSuccess]);
    const account = telegram.createTelegramAccount({ config, client: () => client, store });
    const started = await account.beginQr();
    expect(started.status).toBe('qrWaiting');
    expect(started.qr.url).toBe(
      'tg://login?token=' + Buffer.from('token-bytes').toString('base64url'),
    );
    expect(account.qr().url).toBe(started.qr.url);
    await client.scan(account);
    expect(account.status()).toBe('connected');
    expect(store.read()).toBe('saved-session');
    expect(account.qr()).toBeNull();
    expect(client.calls).toContain('destroy');
  });

  test('a QR sign-in follows the account to its data centre', async () => {
    const client = qrClient([
      loginToken(),
      { className: 'auth.LoginTokenMigrateTo', dcId: 4, token: Buffer.from('x') },
      loginSuccess,
    ]);
    const account = telegram.createTelegramAccount({ config, client: () => client, store });
    await account.beginQr();
    await client.scan(account);
    expect(client.calls).toContainEqual(['switchDC', 4]);
    expect(client.calls).toContainEqual(['auth.ImportLoginToken']);
    expect(account.status()).toBe('connected');
  });

  test('a scanned QR code asks for the 2FA password when the account has one', async () => {
    const client = qrClient([loginToken(), rpcError('SESSION_PASSWORD_NEEDED')]);
    const account = telegram.createTelegramAccount({ config, client: () => client, store });
    await account.beginQr();
    await client.scan(account);
    expect(account.status()).toBe('passwordNeeded');
    expect(await account.password('hunter2')).toEqual({ status: 'connected' });
  });

  test('a QR sign-in that fails in the background says why, once', async () => {
    const client = qrClient([loginToken(), rpcError('SOMETHING_ODD', { code: 400 })]);
    const account = telegram.createTelegramAccount({ config, client: () => client, store });
    await account.beginQr();
    await client.scan(account);
    expect(account.status()).toBe('disconnected');
    expect(account.takeError()).toBe('TELEGRAM_REJECTED');
    expect(account.takeError()).toBeNull();
    expect(store.exists()).toBe(false);
  });

  test('a QR sign-in that cannot start reports the error', async () => {
    const client = qrClient([rpcError('API_ID_INVALID')]);
    const account = telegram.createTelegramAccount({ config, client: () => client, store });
    await expect(account.beginQr()).rejects.toMatchObject({ code: 'TELEGRAM_API_ID_INVALID' });
    expect(account.status()).toBe('disconnected');
    store.write('saved-session');
    await expect(account.beginQr()).rejects.toMatchObject({ code: 'TELEGRAM_CONNECTED' });
  });

  test('disconnect logs the session out on Telegram and deletes it', async () => {
    store.write('saved-session');
    const sessions = [];
    const client = signInClient();
    let released = false;
    const account = telegram.createTelegramAccount({
      config,
      client: (session) => {
        sessions.push(session);
        return client;
      },
      store,
      beforeLogout: async () => {
        released = true;
      },
    });
    expect(await account.disconnect()).toEqual({ status: 'disconnected', loggedOut: true });
    expect(sessions).toEqual(['saved-session']);
    expect(client.calls).toContainEqual(['invoke', 'auth.LogOut']);
    expect(released).toBe(true);
    expect(store.exists()).toBe(false);
  });

  test('disconnect still deletes the local session when Telegram is unreachable', async () => {
    store.write('saved-session');
    const client = signInClient({
      connect: async () => {
        throw new Error('ECONNREFUSED');
      },
    });
    const account = telegram.createTelegramAccount({ config, client: () => client, store });
    expect(await account.disconnect()).toEqual({ status: 'disconnected', loggedOut: false });
    expect(store.exists()).toBe(false);
  });
});

describe('createTelegramUploads', () => {
  let dir;
  let mediaDir;
  let spoolDir;
  let sessionStore;
  let store;
  let sent;
  let failNext;
  let sleeps;
  let remuxed;

  function sendingClient() {
    return {
      connect: async () => {},
      destroy: async () => {},
      sendFile: async (destination, params) => {
        if (failNext.length) throw failNext.shift();
        sent.push({ destination, ...params });
      },
    };
  }

  function uploads(overrides = {}) {
    const account = { store: sessionStore };
    return telegram.createTelegramUploads({
      config,
      account,
      client: sendingClient,
      store,
      locate: (url) => {
        const rel = url.replace('/media-files/', '');
        const file = path.join(mediaDir, rel);
        if (!fs.existsSync(file)) return null;
        return { path: file, kind: /\.(mp4|mov|webm|mkv)$/.test(rel) ? 'video' : 'image', rel };
      },
      captions: (urls) => urls.map((url) => `caption for ${url}`),
      spoolDir,
      remux: async (source, target) => {
        remuxed.push(source);
        fs.writeFileSync(target, mp4());
        return true;
      },
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      ...overrides,
    });
  }

  const add = (name, bytes) => {
    fs.writeFileSync(path.join(mediaDir, name), bytes);
    return `/media-files/${name}`;
  };

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rollcall-tg-uploads-'));
    mediaDir = path.join(dir, 'media');
    spoolDir = path.join(dir, '.telegram-spool');
    fs.mkdirSync(mediaDir);
    sessionStore = telegram.createSessionStore({ file: path.join(dir, 'session'), secret: SECRET });
    sessionStore.write('saved-session');
    store = memoryStore();
    sent = [];
    failNext = [];
    sleeps = [];
    remuxed = [];
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  test('sends photos and videos as albums of up to 10 with a caption per file', async () => {
    const urls = [];
    for (let i = 0; i < 11; i++) urls.push(add(`p${i}.jpg`, JPEG));
    urls.push(add('clip.mp4', mp4()));
    const queue = uploads();
    await queue.start();
    const job = queue.enqueue(urls, 'request-key-1');
    expect(job).toMatchObject({ status: 'queued', total: 12 });
    await setImmediate();
    await queue.idle();
    expect(sent.map((message) => message.file.length || 1)).toEqual([10, 2]);
    expect(sent[0].destination).toBe('me');
    expect(sent[0].caption[0]).toBe(`caption for ${urls[0]}`);
    expect(sent[0].parseMode).toBe(false);
    expect(sent[0].forceDocument).toBe(false);
    const last = sent[1];
    expect(last.supportsStreaming).toBe(true);
    expect(last.file[1].name).toBe('clip.mp4');
    expect(last.attributes[1][0]).toMatchObject({ w: 720, h: 1280, duration: 7 });
    expect(remuxed).toEqual([]);
    expect(queue.job(job.id)).toMatchObject({ status: 'done', sent: 12, skipped: 0 });
  });

  test('same request key returns the same job; sent files are not sent again', async () => {
    const url = add('one.jpg', JPEG);
    const queue = uploads();
    await queue.start();
    const first = queue.enqueue([url], 'request-key-2');
    expect(queue.enqueue([url], 'request-key-2').id).toBe(first.id);
    expect(queue.enqueue([url]).alreadySent).toBe(1);
    await setImmediate();
    await queue.idle();
    const again = queue.enqueue([url]);
    expect(again).toMatchObject({ status: 'done', total: 0, alreadySent: 1 });
    expect(sent).toHaveLength(1);
  });

  test('a video that cannot stream is remuxed into the spool, which is emptied after', async () => {
    const url = add('slow.mp4', mp4({ faststart: false }));
    const queue = uploads();
    await queue.start();
    queue.enqueue([url]);
    await setImmediate();
    await queue.idle();
    expect(remuxed).toEqual([path.join(mediaDir, 'slow.mp4')]);
    expect(sent[0].file.name).toBe('slow.mp4');
    expect(sent[0].supportsStreaming).toBe(true);
    expect(fs.readdirSync(spoolDir)).toEqual([]);
  });

  test('other images go as documents, and missing or oversized files are skipped', async () => {
    const webp = add('still.webp', WEBP);
    const big = path.join(mediaDir, 'huge.jpg');
    fs.writeFileSync(big, JPEG);
    fs.truncateSync(big, telegram.TELEGRAM_FILE_LIMIT + 1);
    const gone = add('gone.jpg', JPEG);
    const queue = uploads();
    await queue.start();
    const job = queue.enqueue([webp, '/media-files/huge.jpg', gone]);
    fs.rmSync(path.join(mediaDir, 'gone.jpg'));
    await setImmediate();
    await queue.idle();
    expect(sent).toHaveLength(1);
    expect(sent[0].forceDocument).toBe(true);
    expect(queue.job(job.id)).toMatchObject({ status: 'done', sent: 1, skipped: 2 });
  });

  test('waits out FLOOD_WAIT and backs off 2/4/8 s before giving up', async () => {
    const url = add('a.jpg', JPEG);
    failNext = [rpcError('FLOOD_WAIT_X', { seconds: 3 })];
    const queue = uploads();
    await queue.start();
    queue.enqueue([url]);
    await setImmediate();
    await queue.idle();
    expect(sleeps).toEqual([4000]);
    expect(sent).toHaveLength(1);

    const other = add('b.jpg', JPEG);
    sleeps = [];
    failNext = [1, 2, 3, 4].map(() => new Error('socket hang up'));
    const job = queue.enqueue([other]);
    await setImmediate();
    await queue.idle();
    expect(sleeps).toEqual([2000, 4000, 8000]);
    expect(queue.job(job.id)).toMatchObject({ status: 'failed', code: 'TELEGRAM_UNREACHABLE' });
  });

  // GramJS gives up on a lost connection without telling whoever waits for it.
  describe('when a connection is lost for good', () => {
    const STALL_MS = 40;
    const hang = () => new Promise(() => {});
    let clients;
    /** Clients whose calls do what `plan` says for each in turn, then work. */
    const flaky = (plan, overrides) => {
      clients = [];
      return uploads({
        stallMs: STALL_MS,
        client: () => {
          const client = { ...sendingClient(), destroyed: 0, ...plan[clients.length] };
          client.destroy = async () => void client.destroyed++;
          clients.push(client);
          return client;
        },
        ...overrides,
      });
    };
    const copies = (files) => {
      const left = [...files];
      const result = { sent: [], failed: [] };
      return {
        result,
        options: {
          destination: 'me',
          next: () => left[0] || null,
          onSent: (file) => void (left.shift(), result.sent.push(file.name)),
          onFailed: (file, code) => void (left.shift(), result.failed.push([file.name, code])),
        },
      };
    };
    const file = (name) => {
      add(name, JPEG);
      return { path: path.join(mediaDir, name), kind: 'image', name };
    };

    test('a send that hangs is tried again on a new connection', async () => {
      const logged = [];
      const queue = flaky([{ sendFile: hang }], { log: (event) => logged.push(event) });
      await queue.start();
      const { options, result } = copies([file('a.jpg'), file('b.jpg')]);
      expect(await queue.sendFiles(options)).toBeNull();
      expect(result).toEqual({ sent: ['a.jpg', 'b.jpg'], failed: [] });
      expect(clients.map(({ destroyed }) => destroyed)).toEqual([1, 1]);
      expect(logged).toEqual([{ event: 'telegram.stalled', code: 'TELEGRAM_UNREACHABLE' }]);
    });

    test('so is connecting, and what comes of it later is not used', async () => {
      let connected;
      const late = { connect: () => new Promise((resolve) => (connected = resolve)) };
      const queue = flaky([late]);
      await queue.start();
      const { options, result } = copies([file('a.jpg')]);
      const code = await queue.sendFiles(options);
      connected();
      await setImmediate();
      expect([code, result.sent]).toEqual([null, ['a.jpg']]);
      const more = copies([file('b.jpg')]);
      expect(await queue.sendFiles(more.options)).toBeNull();
      expect(clients).toHaveLength(3);
    });

    test('a client that says it could not connect is not sent anything', async () => {
      const logged = [];
      const refused = { connect: async () => false, sendFile: hang, getDialogs: hang };
      const options = { stallMs: 60_000, log: (event) => logged.push(event) };
      const queue = flaky([refused, refused, {}, refused], options);
      await queue.start();
      const round = copies([file('a.jpg')]);
      expect(await queue.sendFiles(round.options)).toBeNull();
      expect(round.result.sent).toEqual(['a.jpg']);
      expect(sleeps).toEqual([2000, 4000]);
      expect(clients.map(({ destroyed }) => destroyed)).toEqual([1, 1, 1]);
      await expect(queue.chats()).rejects.toThrow('TELEGRAM_UNREACHABLE');
      expect(logged).toEqual([]);
    });

    test('it gives up after the retries, keeps the file, and the next round works', async () => {
      const queue = flaky(Array.from({ length: 4 }, () => ({ sendFile: hang })));
      await queue.start();
      const { options, result } = copies([file('a.jpg')]);
      expect(await queue.sendFiles(options)).toBe('TELEGRAM_UNREACHABLE');
      expect(result).toEqual({ sent: [], failed: [] });
      expect(sleeps).toEqual([2000, 4000, 8000]);
      expect(await queue.sendFiles(options)).toBeNull();
      expect(result.sent).toEqual(['a.jpg']);
    });

    test('a slow upload that keeps moving is not cut off', async () => {
      const queue = flaky([
        {
          sendFile: async (destination, { progressCallback }) => {
            for (let part = 1; part <= 8; part++) {
              await sleepFor(STALL_MS / 2);
              progressCallback(part / 8);
            }
            sent.push({ destination });
          },
        },
      ]);
      await queue.start();
      const { options, result } = copies([file('big.jpg')]);
      expect(await queue.sendFiles(options)).toBeNull();
      expect(result.sent).toEqual(['big.jpg']);
      expect(clients).toHaveLength(1);
    });

    test('a wait that Telegram asks for is no stall, and is logged once per send', async () => {
      const logged = [];
      let throttle;
      const throttled = uploads({
        stallMs: STALL_MS,
        log: (event) => logged.push(event),
        client: (session, options, { onThrottled }) => {
          throttle = onThrottled;
          return {
            ...sendingClient(),
            sendFile: async () => {
              for (const seconds of [0.1, 0.2]) {
                onThrottled(seconds);
                await sleepFor(seconds * 1000);
              }
            },
          };
        },
      });
      await throttled.start();
      const { options, result } = copies([file('a.jpg')]);
      expect(await throttled.sendFiles(options)).toBeNull();
      expect(result.sent).toEqual(['a.jpg']);
      expect(logged).toHaveLength(1);
      expect(logged[0].event).toBe('telegram.throttled');
      expect(logged[0].code).toMatch(
        /^Telegram asked 2 time\(s\) to wait, up to 0.2 s, in \d+ s for 0 MB$/,
      );
      // After the send nobody listens any more.
      throttle(5);
      expect(logged).toHaveLength(1);
    });

    test('the real client reports waits and still passes them on', async () => {
      const waits = [];
      const client = telegram.gramjsClient('', config, { onThrottled: (s) => waits.push(s) });
      const flood = rpcError('FLOOD_PREMIUM_WAIT_X', { seconds: 7 });
      const answers = [flood, new Error('socket hang up'), 'saved'];
      const sender = {
        isConnected: () => true,
        send: async () => {
          const answer = answers.shift();
          if (answer instanceof Error) throw answer;
          return answer;
        },
      };
      client._sender = sender;
      client.getSender = async () => sender;
      telegram.watchThrottling(client, (seconds) => waits.push(seconds));
      const watched = await client.getSender(2);
      expect(watched.isConnected()).toBe(true);
      await expect(watched.send()).rejects.toBe(flood);
      await expect(watched.send()).rejects.toThrow('socket hang up');
      expect(await watched.send()).toBe('saved');
      expect(waits).toEqual([7]);
      await client.destroy().catch(() => {});
    });

    test('a job fails instead of staying on uploading, and closing cannot hang', async () => {
      const stuck = { sendFile: hang, destroy: hang };
      clients = [];
      const queue = uploads({
        stallMs: STALL_MS,
        closeMs: 5,
        client: () => ({ ...sendingClient(), ...stuck }),
      });
      await queue.start();
      const job = queue.enqueue([add('a.jpg', JPEG)]);
      await setImmediate();
      await queue.idle();
      expect(queue.job(job.id)).toMatchObject({ status: 'failed', code: 'TELEGRAM_UNREACHABLE' });
    });

    test('stopping does not wait for it', async () => {
      const queue = flaky([{ sendFile: hang }], { stallMs: 60_000 });
      await queue.start();
      const { options } = copies([file('a.jpg')]);
      const round = queue.sendFiles(options);
      await sleepFor(10);
      await queue.stop();
      expect(await round).toBe('TELEGRAM_STOPPED');
    });

    test('the list of chats fails and can be asked for again', async () => {
      const dialogs = [{ id: '-1001', title: 'Mine', entity: { className: 'Chat' } }];
      const queue = flaky([{ getDialogs: hang }, { getDialogs: async () => dialogs }]);
      await expect(queue.chats()).rejects.toThrow('TELEGRAM_UNREACHABLE');
      expect((await queue.chats()).chats.map(({ title }) => title)).toContain('Mine');
    });
  });

  test('a revoked session fails the job and signs out', async () => {
    const url = add('a.jpg', JPEG);
    failNext = [rpcError('AUTH_KEY_UNREGISTERED')];
    const queue = uploads();
    await queue.start();
    const job = queue.enqueue([url]);
    await setImmediate();
    await queue.idle();
    expect(queue.job(job.id)).toMatchObject({ status: 'failed', code: 'TELEGRAM_AUTH' });
    expect(sessionStore.exists()).toBe(false);
    expect(() => queue.enqueue([url])).toThrow('TELEGRAM_NOT_CONNECTED');
  });

  test('a restart resumes an interrupted job without re-sending what Telegram accepted', async () => {
    const urls = [add('a.jpg', JPEG), add('b.jpg', JPEG)];
    store.set(
      'telegram-jobs',
      {
        id: 'job-1',
        requestKey: null,
        status: 'uploading',
        code: null,
        items: urls.map((url) => ({ url })),
        sent: [urls[0]],
        skipped: [],
        alreadySent: 0,
        attempts: 1,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      'job-1',
    );
    fs.mkdirSync(spoolDir);
    fs.writeFileSync(path.join(spoolDir, 'leftover.mp4'), 'x');
    const queue = uploads();
    await queue.start();
    await queue.idle();
    expect(sent).toHaveLength(1);
    expect(sent[0].caption).toBe(`caption for ${urls[1]}`);
    expect(queue.job('job-1')).toMatchObject({ status: 'done', sent: 2 });
    expect(fs.readdirSync(spoolDir)).toEqual([]);
  });

  test('an automatic job skips a file that became a Vault item, a manual one does not', async () => {
    const a = add('a.jpg', JPEG);
    const b = add('b.jpg', JPEG);
    const vaulted = new Set([b]);
    const queue = uploads({ isVaulted: (url) => vaulted.has(url) });
    await queue.start();
    const auto = queue.enqueue([a, b], undefined, { auto: true });
    await setImmediate();
    await queue.idle();
    expect(queue.job(auto.id)).toMatchObject({ status: 'done', sent: 1, skipped: 1 });
    expect(sent).toHaveLength(1);
    expect(sent[0].file.name).toBe('a.jpg');
    const manual = queue.enqueue([b]);
    await setImmediate();
    await queue.idle();
    expect(queue.job(manual.id)).toMatchObject({ status: 'done', sent: 1 });
  });

  test('a job keeps the chat it was queued for (RC-118)', async () => {
    const a = add('a.jpg', JPEG);
    const b = add('b.jpg', JPEG);
    const resolved = [];
    let cachedChannel = false;
    let dialogsFetched = 0;
    const client = () => ({
      ...sendingClient(),
      // A fresh connection knows a channel's access hash only after getDialogs.
      getInputEntity: async (peer) => {
        resolved.push(peer);
        if (!cachedChannel) throw new Error('Could not find the input entity for {}');
        return { channel: peer };
      },
      getDialogs: async () => {
        dialogsFetched++;
        cachedChannel = true;
        return [];
      },
    });
    const queue = uploads({ client });
    await queue.start();
    const job = queue.enqueue([a], undefined, { auto: true, destination: '-1001234567890' });
    const manual = queue.enqueue([b]);
    await setImmediate();
    await queue.idle();
    // Both jobs share a createdAt, so they may run in either order.
    const byFile = Object.fromEntries(
      sent.map((message) => [message.file.name, message.destination]),
    );
    expect(byFile).toEqual({ 'a.jpg': { channel: '-1001234567890' }, 'b.jpg': 'me' });
    expect(dialogsFetched).toBe(1);
    expect(queue.job(job.id)).toMatchObject({ status: 'done', sent: 1 });
    expect(queue.job(manual.id)).toMatchObject({ status: 'done', sent: 1 });
    expect(store.get('telegram-jobs', job.id).destination).toBe('-1001234567890');
    expect(() => queue.enqueue([add('c.jpg', JPEG)], undefined, { destination: 'nope' })).toThrow(
      'TELEGRAM_DESTINATION_INVALID',
    );
  });

  test('a chat that cannot be resolved fails the job as a destination error', async () => {
    const a = add('a.jpg', JPEG);
    const client = () => ({
      ...sendingClient(),
      getInputEntity: async () => {
        throw new Error('Could not find the input entity for {}');
      },
      getDialogs: async () => [],
    });
    const queue = uploads({ client });
    await queue.start();
    const job = queue.enqueue([a], undefined, { destination: '-1009' });
    await setImmediate();
    await queue.idle();
    expect(queue.job(job.id)).toMatchObject({ status: 'failed', code: 'TELEGRAM_DESTINATION' });
  });

  test('lists the chats the account can post to, cached for 5 minutes (RC-118)', async () => {
    let clock = 1_000_000;
    let fetches = 0;
    let destroyed = 0;
    const entity = (className, fields = {}) => ({ className, ...fields });
    const dialogs = [
      { id: 42, title: 'Me', entity: entity('User', { self: true }) },
      { id: 7, title: 'Alice', entity: entity('User') },
      { id: 8, title: 'Gone', entity: entity('User', { deleted: true }) },
      { id: -55, title: 'Family', entity: entity('Chat') },
      { id: -56, title: 'Old group', entity: entity('Chat', { left: true }) },
      {
        id: -57,
        title: 'Muted group',
        entity: entity('Chat', { defaultBannedRights: { sendMedia: true } }),
      },
      { id: '-1001', title: 'My channel', entity: entity('Channel', { creator: true }) },
      { id: '-1002', title: 'News', entity: entity('Channel') },
      {
        id: '-1003',
        title: 'Posted channel',
        entity: entity('Channel', { adminRights: { postMessages: true } }),
      },
      { id: '-1004', title: 'Supergroup', entity: entity('Channel', { megagroup: true }) },
      {
        id: '-1005',
        title: 'Banned',
        entity: entity('Channel', { megagroup: true, bannedRights: { sendMedia: true } }),
      },
      { id: '-1006', title: 'Forbidden', entity: entity('ChannelForbidden') },
    ];
    const client = () => ({
      ...sendingClient(),
      destroy: async () => {
        destroyed++;
      },
      getDialogs: async () => {
        fetches++;
        return dialogs;
      },
    });
    const queue = uploads({ client, now: () => clock });
    const first = await queue.chats();
    expect(first.chats).toEqual([
      { id: 'me', title: 'Saved Messages', kind: 'saved' },
      { id: '7', title: 'Alice', kind: 'user' },
      { id: '-55', title: 'Family', kind: 'group' },
      { id: '-1001', title: 'My channel', kind: 'channel' },
      { id: '-1003', title: 'Posted channel', kind: 'channel' },
      { id: '-1004', title: 'Supergroup', kind: 'group' },
    ]);
    expect(destroyed).toBe(1);
    clock += 4 * 60_000;
    await queue.chats();
    expect(fetches).toBe(1);
    await queue.chats({ refresh: true });
    expect(fetches).toBe(2);
    clock += 6 * 60_000;
    await queue.chats();
    expect(fetches).toBe(3);
    sessionStore.remove();
    await expect(queue.chats()).rejects.toThrow('TELEGRAM_NOT_CONNECTED');
  });

  test('refuses unknown files, bad input and sending while signed out', async () => {
    const queue = uploads();
    await queue.start();
    expect(() => queue.enqueue([])).toThrow('TELEGRAM_URLS_INVALID');
    expect(() => queue.enqueue(['/media-files/nope.jpg'])).toThrow('NOT_FOUND');
    expect(() => queue.enqueue([add('a.jpg', JPEG)], 'bad key!')).toThrow(
      'TELEGRAM_REQUEST_KEY_INVALID',
    );
    sessionStore.remove();
    expect(() => queue.enqueue([add('b.jpg', JPEG)])).toThrow('TELEGRAM_NOT_CONNECTED');
  });
});
