/* global Response */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  TELEGRAM_SEND_LIMIT,
  canSendToTelegram,
  chatLabel,
  deliveryText,
  fetchTelegramChats,
  fetchTelegramStatus,
  jobSummary,
  resendLabel,
  sendSummary,
  sendToTelegram,
  telegramErrorText,
  telegramMessage,
} from '../web/src/lib/telegram.js';
import { ApiError } from '../web/src/lib/rollcall-api.js';

// Browser helpers for Send to Telegram (web/src/lib/telegram.js, RC-114).
const saved = { fetch: globalThis.fetch, window: globalThis.window, document: globalThis.document };
let calls;

beforeEach(() => {
  calls = [];
  globalThis.window = { dispatchEvent: () => {} };
  globalThis.document = { cookie: 'rollcall_csrf=csrf-token' };
  globalThis.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  globalThis.fetch = async (url, options) => {
    const body = JSON.parse(options.body);
    calls.push({ url, options, body });
    return new Response(
      JSON.stringify({ id: `job-${calls.length}`, total: body.urls.length - 1, alreadySent: 1 }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };
});

afterEach(() => {
  globalThis.fetch = saved.fetch;
  globalThis.window = saved.window;
  globalThis.document = saved.document;
  delete globalThis.localStorage;
});

describe('web telegram helpers', () => {
  test('offers sending only with a connected session and an open Vault', () => {
    const connected = { configured: true, account: 'connected', vaultLocked: false };
    expect(canSendToTelegram(connected)).toBe(true);
    expect(canSendToTelegram({ ...connected, vaultLocked: true })).toBe(false);
    expect(canSendToTelegram({ ...connected, account: 'codeSent' })).toBe(false);
    expect(canSendToTelegram({ configured: false })).toBe(false);
    expect(canSendToTelegram(null)).toBe(false);
  });

  test('splits large selections into requests with their own keys and CSRF', async () => {
    const urls = Array.from({ length: TELEGRAM_SEND_LIMIT + 2 }, (_, i) => `/media-files/${i}.jpg`);
    const result = await sendToTelegram(urls);
    expect(calls.map((call) => call.body.urls.length)).toEqual([TELEGRAM_SEND_LIMIT, 2]);
    expect(calls[0].url).toBe('/api/telegram/send');
    expect(calls[0].options.headers.get('X-Rollcall-CSRF')).toBe('csrf-token');
    expect(calls[0].body.requestKey).not.toBe(calls[1].body.requestKey);
    expect(result).toMatchObject({ queued: TELEGRAM_SEND_LIMIT, alreadySent: 2 });
  });

  test('every server code has its own message', () => {
    const codes = [
      'TELEGRAM_PHONE_INVALID',
      'TELEGRAM_NO_ACCOUNT',
      'TELEGRAM_CODE_INVALID',
      'TELEGRAM_CODE_EXPIRED',
      'TELEGRAM_PASSWORD_INVALID',
      'TELEGRAM_NO_SIGN_IN',
      'TELEGRAM_FLOOD_WAIT',
      'TELEGRAM_API_ID_INVALID',
      'TELEGRAM_EMAIL_SETUP_REQUIRED',
      'TELEGRAM_NO_OTHER_METHOD',
      'TELEGRAM_QR_EXPIRED',
      'TELEGRAM_BUSY',
      'TELEGRAM_CONNECTED',
      'TELEGRAM_NOT_CONNECTED',
      'TELEGRAM_AUTH',
      'TELEGRAM_DESTINATION',
      'TELEGRAM_TOO_LARGE',
      'TELEGRAM_PHOTO_REJECTED',
      'TELEGRAM_REJECTED',
      'TELEGRAM_UNREACHABLE',
      'UNSUPPORTED',
      'NOT_FOUND',
      'VAULT_LOCKED',
      'PERSON_VAULTED',
      'AUTO_SEND_INVALID',
      'AUTO_SEND_OFF',
      'TELEGRAM_DESTINATION_INVALID',
    ];
    for (const code of codes) expect(telegramMessage(code)).not.toContain(code);
    expect(telegramMessage('TELEGRAM_FLOOD_WAIT', { seconds: 30 })).toContain('30 s');
    expect(telegramMessage('SOMETHING_NEW')).toBe('SOMETHING_NEW');
    expect(telegramMessage(null)).toBe('Sending to Telegram failed.');
    expect(telegramErrorText(new Error('offline'))).toBe('offline');
  });

  test('reads the chat list, refreshed on request, and labels each chat (RC-118)', async () => {
    const urls = [];
    globalThis.fetch = async (url) => {
      urls.push(url);
      return new Response(JSON.stringify({ chats: [], fetchedAt: 1, defaultDestination: 'me' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };
    expect(await fetchTelegramChats()).toEqual({
      chats: [],
      fetchedAt: 1,
      defaultDestination: 'me',
    });
    await fetchTelegramChats({ refresh: true });
    expect(urls).toEqual(['/api/telegram/chats', '/api/telegram/chats?refresh=1']);
    expect(chatLabel({ id: 'me', title: 'Saved Messages', kind: 'saved' })).toBe('Saved Messages');
    expect(chatLabel({ id: '-1001', title: 'Clips', kind: 'channel' })).toBe('Clips (channel)');
    expect(chatLabel({ id: '7', title: 'Alice', kind: 'user' })).toBe('Alice (person)');
  });

  test('reads the status and treats a failed read as unknown', async () => {
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ configured: false }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    expect(await fetchTelegramStatus()).toEqual({ configured: false });
    globalThis.fetch = async () => {
      throw new Error('offline');
    };
    expect(await fetchTelegramStatus()).toBeNull();
  });

  test('a 401 from the status probe does not sign the app out', async () => {
    const events = [];
    globalThis.window = { dispatchEvent: (event) => events.push(event.type) };
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ error: 'unauthorized' }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      });
    expect(await fetchTelegramStatus()).toBeNull();
    expect(events).toEqual([]);
  });

  test('says where the login code went and how else it can come', () => {
    expect(deliveryText({ via: 'app', length: 5 })).toContain('message from “Telegram”');
    expect(deliveryText({ via: 'app', length: 5 })).toContain('5-digit');
    expect(deliveryText({ via: 'email', length: 6, emailPattern: 'o***@e.com' })).toContain(
      'o***@e.com',
    );
    for (const via of ['sms', 'call', 'fragment']) expect(deliveryText({ via })).toBeTruthy();
    expect(deliveryText(null)).toContain('Check your Telegram apps');
    expect(resendLabel('sms')).toBe('Send by SMS instead');
    expect(resendLabel('call')).toBe('Call me instead');
    expect(resendLabel('fragment')).toContain('Fragment');
    expect(resendLabel(null)).toBe('');
  });

  test('summarises each job state', () => {
    const base = { total: 3, sent: 1, skipped: 0, createdAt: 0, code: null };
    expect(jobSummary({ ...base, status: 'queued' })).toContain('3 queued');
    expect(jobSummary({ ...base, status: 'uploading' })).toContain('sending 1/3');
    expect(jobSummary({ ...base, status: 'done', sent: 3 })).toContain('3 sent');
    expect(jobSummary({ ...base, status: 'done', total: 0 })).toContain('already sent');
    expect(sendSummary({ queued: 0, alreadySent: 0 })).toBe('Nothing to send.');
  });

  test('describes results and errors in words', () => {
    expect(sendSummary({ queued: 3, alreadySent: 1 })).toBe(
      'Sending 3 files to Telegram (1 file already sent).',
    );
    expect(sendSummary({ queued: 0, alreadySent: 2 })).toBe('Already sent to Telegram.');
    expect(telegramMessage('VAULT_LOCKED')).toBe('Unlock the Vault to send to Telegram.');
    expect(telegramErrorText(new ApiError('TELEGRAM_NOT_CONNECTED', 409))).toBe(
      'Connect Telegram in Maintenance first.',
    );
    const job = {
      status: 'failed',
      code: 'TELEGRAM_AUTH',
      total: 4,
      sent: 2,
      skipped: 1,
      createdAt: 0,
    };
    expect(jobSummary(job)).toContain('failed after 2/4, 1 skipped — The Telegram session ended.');
  });
});
