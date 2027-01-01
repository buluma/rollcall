'use strict';

// Send to Telegram (RC-114, ported from Hentai-Park HP-28). Library media goes
// to the owner's Telegram Saved Messages, or an operator-pinned chat, as the
// owner's own user account (not a bot), so files up to 2000 MiB fit. The
// session is Rollcall's own, separate from tgdl's and Hentai-Park's, because
// one auth key used from two places is revoked with AUTH_KEY_DUPLICATED.
// Local copies are kept after upload.

const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { execFile } = require('node:child_process');

/**
 * A user account uploads files of up to 2000 MiB: 4000 parts of 512 KiB.
 * Premium accounts may send 4000 MiB, but the limit used is the one every
 * account has.
 */
const TELEGRAM_FILE_LIMIT = 4000 * 512 * 1024;
/** Larger images, or formats other than JPEG and PNG, go as documents instead of compressed photos. */
const TELEGRAM_PHOTO_LIMIT = 10 * 1024 * 1024;
const TELEGRAM_ALBUM_SIZE = 10;
/** Media captions are limited to 1024 characters for accounts without Premium. */
const TELEGRAM_CAPTION_LIMIT = 1024;
/** Retries after the first attempt of each send. */
const TELEGRAM_RETRIES = 3;
/**
 * Parallel upload.saveBigFilePart requests per file. One part in flight at a
 * time caps uploads near 1 MiB/s from heimdal; GramJS calls more than 16
 * unstable.
 */
const TELEGRAM_UPLOAD_WORKERS = 8;
/** Most items one send request may name. */
const TELEGRAM_SEND_LIMIT = 500;
/** A FLOOD_WAIT longer than this fails the job instead of holding the queue. */
const FLOOD_WAIT_LIMIT = 3600;
/** Codes that are about one file, so that others may still go. */
const FILE_PROBLEMS = new Set([
  'NOT_FOUND',
  'UNSUPPORTED',
  'TELEGRAM_TOO_LARGE',
  'TELEGRAM_PHOTO_REJECTED',
  'TELEGRAM_REJECTED',
]);
const SIGN_IN_TTL_MS = 10 * 60_000;
/** Finished jobs are kept this long for the status list; what was sent is remembered for good. */
const JOB_RETENTION_MS = 30 * 24 * 60 * 60_000;
const REMUX_TIMEOUT_MS = 15 * 60_000;
/** An upload that gets no part across for this long has lost its connection. */
const STALL_MS = 5 * 60_000;
/** How long closing a connection may take before it is left to itself. */
const CLOSE_MS = 10_000;
/** How long the list of chats the account can post to is reused (RC-118). */
const CHATS_TTL_MS = 5 * 60_000;
const MOOV_LIMIT = 32 * 1024 * 1024;

const JOBS = 'telegram-jobs';
const SENT = 'telegram-sent';

const VIDEO_EXTS = new Set(['.mp4', '.mov', '.webm', '.mkv']);
// Containers whose files can be sent as they are when the moov box comes
// first; the rest are remuxed into a streamable MP4.
const MP4_EXTS = new Set(['.mp4', '.mov']);

function failure(status, code, details) {
  return Object.assign(new Error(code), {
    status,
    code,
    publicError: true,
    ...(details ? { details } : {}),
  });
}

/** Saved Messages, a public @username, or a numeric chat id (channels use the -100… form). */
function validDestination(peer) {
  return (
    typeof peer === 'string' &&
    (peer === 'me' || /^@[A-Za-z][A-Za-z0-9_]{3,31}$/.test(peer) || /^-?[1-9]\d{0,18}$/.test(peer))
  );
}

/**
 * The operator pins the Telegram app credentials (ROLLCALL_TELEGRAM_API_ID and
 * ROLLCALL_TELEGRAM_API_HASH from my.telegram.org) and optionally the
 * destination (ROLLCALL_TELEGRAM_DESTINATION, default Saved Messages). Neither
 * set hides the feature; one without the other, a malformed value, or no
 * ROLLCALL_SESSION_SECRET to seal the session with fails startup.
 */
function telegramConfig(env = process.env) {
  const id = env.ROLLCALL_TELEGRAM_API_ID?.trim();
  const hash = env.ROLLCALL_TELEGRAM_API_HASH?.trim();
  const peer = env.ROLLCALL_TELEGRAM_DESTINATION?.trim() || 'me';
  if (!id && !hash) return undefined;
  if (!id || !hash)
    throw new Error('ROLLCALL_TELEGRAM_API_ID and ROLLCALL_TELEGRAM_API_HASH must be set together');
  if (!/^[1-9]\d{0,9}$/.test(id) || Number(id) > 2 ** 31 - 1)
    throw new Error('ROLLCALL_TELEGRAM_API_ID is not a valid api_id');
  if (!/^[0-9a-f]{32}$/i.test(hash))
    throw new Error('ROLLCALL_TELEGRAM_API_HASH is not a valid api_hash');
  if (!validDestination(peer))
    throw new Error('ROLLCALL_TELEGRAM_DESTINATION must be me, an @username or a numeric chat id');
  if (!env.ROLLCALL_SESSION_SECRET)
    throw new Error('Sending to Telegram requires ROLLCALL_SESSION_SECRET to encrypt its session');
  return { apiId: Number(id), apiHash: hash.toLowerCase(), destination: peer };
}

/**
 * A GramJS user client with its own StringSession. GramJS's own logging is
 * off so nothing it holds is printed. Loaded on first use so the library
 * costs nothing when the feature is off. `onThrottled` hears how many seconds
 * Telegram wants a part of an upload to wait.
 */
function gramjsClient(session, config, { onThrottled } = {}) {
  const { TelegramClient } = require('telegram');
  const { StringSession } = require('telegram/sessions');
  const { Logger, LogLevel } = require('telegram/extensions/Logger');
  const client = new TelegramClient(new StringSession(session), config.apiId, config.apiHash, {
    connectionRetries: 3,
    // FLOOD_WAIT always reaches the queue, which counts it as an attempt and waits the stated time.
    floodSleepThreshold: 0,
    baseLogger: new Logger(LogLevel.NONE),
    deviceModel: 'Rollcall',
    systemVersion: 'Server',
    appVersion: '1.0',
  });
  if (onThrottled) watchThrottling(client, onThrottled);
  return client;
}

/**
 * GramJS's upload loop waits out a FLOOD_WAIT and sends the part again without
 * telling anyone, so an upload that Telegram slows down looks like a slow line.
 * It asks for a sender for every part; this listens to what that one answers.
 */
function watchThrottling(client, onThrottled) {
  const getSender = client.getSender.bind(client);
  client.getSender = async (...args) => {
    const sender = await getSender(...args);
    return {
      isConnected: () => sender.isConnected(),
      async send(request) {
        try {
          return await sender.send(request);
        } catch (error) {
          const { wait } = telegramError(error);
          if (wait !== undefined) onThrottled(wait);
          throw error;
        }
      },
    };
  };
}

const gramjs = () => require('telegram');

/** Maps a GramJS error to a stable code. Raw messages never leave this function. */
function telegramError(error) {
  const own = error?.code;
  if (
    typeof own === 'string' &&
    /^(?:OFFLINE_FILE_CHANGED|NOT_FOUND|UNSUPPORTED|TELEGRAM_[A-Z_]+)$/.test(own)
  )
    return { code: own, retry: false };
  const message = String(error?.errorMessage ?? '');
  const seconds = error?.seconds;
  if (
    typeof seconds === 'number' &&
    (message === 'FLOOD' ||
      /^FLOOD_(?:PREMIUM_)?WAIT/.test(message) ||
      error?.constructor?.name === 'FloodWaitError')
  )
    return { code: 'TELEGRAM_FLOOD_WAIT', retry: true, wait: Math.max(0, Math.ceil(seconds)) };
  if (
    /^(?:AUTH_KEY_UNREGISTERED|AUTH_KEY_INVALID|AUTH_KEY_DUPLICATED|SESSION_REVOKED|SESSION_EXPIRED|USER_DEACTIVATED(?:_BAN)?)$/.test(
      message,
    )
  )
    return { code: 'TELEGRAM_AUTH', retry: false, auth: true };
  if (
    /^(?:FILE_PARTS_INVALID|FILE_PART_TOO_BIG|FILE_PART_SIZE_INVALID|FILE_TOO_LARGE|MEDIA_FILE_TOO_LARGE)$/.test(
      message,
    )
  )
    return { code: 'TELEGRAM_TOO_LARGE', retry: false };
  if (
    /^(?:PEER_ID_INVALID|CHAT_WRITE_FORBIDDEN|CHANNEL_PRIVATE|CHAT_ADMIN_REQUIRED|USERNAME_INVALID|USERNAME_NOT_OCCUPIED|CHAT_SEND_MEDIA_FORBIDDEN)$/.test(
      message,
    ) ||
    /Cannot find any entity|Could not find the input entity/i.test(String(error?.message ?? ''))
  )
    return { code: 'TELEGRAM_DESTINATION', retry: false };
  if (/^(?:PHOTO_|IMAGE_PROCESS_FAILED)/.test(message))
    return { code: 'TELEGRAM_PHOTO_REJECTED', retry: false };
  // Other 4xx RPC errors are permanent; 5xx, timeouts and dropped connections are worth retrying.
  if (message && typeof own === 'number' && own >= 400 && own < 500)
    return { code: 'TELEGRAM_REJECTED', retry: false };
  return { code: 'TELEGRAM_UNREACHABLE', retry: true };
}

/**
 * The signed-in session, sealed with AES-256-GCM under a key derived from
 * ROLLCALL_SESSION_SECRET (domain-separated, like the Vault cookie secret).
 * It lives in its own 0600 file beside rollcall.sqlite, not in the database,
 * so SQLite backups, reconciliation backups and exports never carry it. A
 * file that no longer opens (the secret was rotated) reads as signed out.
 */
function createSessionStore({ file, secret }) {
  const key = crypto.createHmac('sha256', secret).update('rollcall-telegram-session').digest();
  const encode = (buffer) => buffer.toString('base64url');
  function seal(session) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const body = Buffer.concat([cipher.update(session, 'utf8'), cipher.final()]);
    return ['v1', encode(iv), encode(cipher.getAuthTag()), encode(body)].join('.');
  }
  function open(text) {
    const [version, iv, tag, body] = text.trim().split('.');
    if (version !== 'v1' || !iv || !tag || !body) return undefined;
    try {
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64url'));
      decipher.setAuthTag(Buffer.from(tag, 'base64url'));
      return Buffer.concat([
        decipher.update(Buffer.from(body, 'base64url')),
        decipher.final(),
      ]).toString('utf8');
    } catch {
      return undefined;
    }
  }
  return {
    read() {
      let text;
      try {
        text = fs.readFileSync(file, 'utf8');
      } catch {
        return undefined;
      }
      return open(text) || undefined;
    },
    write(session) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const temp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
      fs.writeFileSync(temp, seal(session), { mode: 0o600, flag: 'wx' });
      fs.renameSync(temp, file);
    },
    remove() {
      fs.rmSync(file, { force: true });
    },
    exists() {
      return this.read() !== undefined;
    },
  };
}

/** Normalises a phone number to + and digits; anything else is refused. */
function telegramPhone(value) {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (raw.length > 32 || !/^\+?[\d\s().-]+$/.test(raw))
    throw failure(400, 'TELEGRAM_PHONE_INVALID');
  const digits = raw.replace(/\D/g, '');
  if (digits.length < 7 || digits.length > 15) throw failure(400, 'TELEGRAM_PHONE_INVALID');
  return '+' + digits;
}

// Where Telegram sent a login code, by the auth.SentCodeType it answered with.
const SENT_CODE_VIA = {
  'auth.SentCodeTypeApp': 'app',
  'auth.SentCodeTypeSms': 'sms',
  'auth.SentCodeTypeSmsWord': 'sms',
  'auth.SentCodeTypeSmsPhrase': 'sms',
  'auth.SentCodeTypeFirebaseSms': 'sms',
  'auth.SentCodeTypeCall': 'call',
  'auth.SentCodeTypeFlashCall': 'call',
  'auth.SentCodeTypeMissedCall': 'call',
  'auth.SentCodeTypeEmailCode': 'email',
  'auth.SentCodeTypeFragmentSms': 'fragment',
};
// What auth.resendCode would switch to, by the auth.CodeType in next_type.
const NEXT_CODE_VIA = {
  'auth.CodeTypeSms': 'sms',
  'auth.CodeTypeCall': 'call',
  'auth.CodeTypeFlashCall': 'call',
  'auth.CodeTypeMissedCall': 'call',
  'auth.CodeTypeFragmentSms': 'fragment',
};

/**
 * Where the code went, for the sign-in form: {via, length, emailPattern,
 * next}. `emailPattern` is Telegram's own masked address (e.g. a***@g***.com).
 * An account that must add a login email first gets no code at all.
 */
function codeDelivery(sent) {
  const type = sent?.type?.className;
  if (type === 'auth.SentCodeTypeSetUpEmailRequired')
    throw failure(409, 'TELEGRAM_EMAIL_SETUP_REQUIRED');
  return {
    via: SENT_CODE_VIA[type] || 'unknown',
    length: typeof sent?.type?.length === 'number' ? sent.type.length : null,
    emailPattern: typeof sent?.type?.emailPattern === 'string' ? sent.type.emailPattern : null,
    next: NEXT_CODE_VIA[sent?.nextType?.className] || null,
  };
}

/**
 * The sign-in flow (phone, code, then the 2FA password when the account has
 * one) and the session it produces. Codes and passwords are used once and
 * never stored, logged or returned. The half-finished sign-in lives in memory
 * only and expires like Telegram's code does.
 */
function createTelegramAccount({ config, client, store, beforeLogout }) {
  let pending;
  let busy = false;
  // Why a QR sign-in that failed in the background ended; read once by the next status.
  let lastError = null;
  const credentials = () => ({ apiId: config.apiId, apiHash: config.apiHash });

  function status() {
    if (pending)
      return { code: 'codeSent', qr: 'qrWaiting', password: 'passwordNeeded' }[pending.step];
    return store.exists() ? 'connected' : 'disconnected';
  }

  // The answer to every sign-in step: the status, plus where the code went while one is awaited.
  const reply = () =>
    pending?.step === 'code'
      ? { status: status(), delivery: pending.delivery }
      : pending?.step === 'qr'
        ? { status: status(), qr: pending.qr }
        : { status: status() };

  async function exclusive(action) {
    if (busy) throw failure(409, 'TELEGRAM_BUSY');
    busy = true;
    try {
      return await action();
    } finally {
      busy = false;
    }
  }

  async function drop() {
    const current = pending;
    pending = undefined;
    if (current) {
      clearTimeout(current.timer);
      clearTimeout(current.qrTimer);
      await current.client.destroy().catch(() => {});
    }
  }

  function signInError(error) {
    if (error?.publicError) throw error;
    const message = String(error?.errorMessage ?? '');
    const mapped = telegramError(error);
    if (mapped.code === 'TELEGRAM_FLOOD_WAIT')
      throw failure(429, 'TELEGRAM_FLOOD_WAIT', { seconds: mapped.wait });
    if (/^PHONE_NUMBER_(?:INVALID|FLOOD)$/.test(message))
      throw failure(400, 'TELEGRAM_PHONE_INVALID');
    if (/^PHONE_NUMBER_(?:BANNED|UNOCCUPIED)$/.test(message))
      throw failure(400, 'TELEGRAM_NO_ACCOUNT');
    if (/^(?:PHONE|EMAIL)_CODE_(?:INVALID|EMPTY)$/.test(message))
      throw failure(400, 'TELEGRAM_CODE_INVALID');
    if (message === 'SEND_CODE_UNAVAILABLE') throw failure(409, 'TELEGRAM_NO_OTHER_METHOD');
    if (message === 'PHONE_CODE_EXPIRED') throw failure(409, 'TELEGRAM_CODE_EXPIRED');
    if (/^PASSWORD_(?:HASH_INVALID|MISSING)$/.test(message))
      throw failure(400, 'TELEGRAM_PASSWORD_INVALID');
    if (/^API_ID_(?:INVALID|PUBLISHED_FLOOD)$/.test(message))
      throw failure(502, 'TELEGRAM_API_ID_INVALID');
    throw failure(502, mapped.retry ? 'TELEGRAM_UNREACHABLE' : 'TELEGRAM_REJECTED');
  }

  async function finish(current) {
    const session = String(current.client.session.save() ?? '');
    if (!session) {
      await drop();
      throw failure(502, 'TELEGRAM_REJECTED');
    }
    store.write(session);
    await drop();
  }

  /**
   * Fetches a login token for the QR code, or completes the sign-in once the
   * owner has scanned it. Runs on start, again before each token expires, and
   * when Telegram reports the scan (updateLoginToken); a scan is also noticed
   * by the next refresh, should that update not arrive. An account in another
   * data centre answers with LoginTokenMigrateTo, imported there.
   */
  async function refreshQr(current, rethrow = false) {
    if (current.refreshing) return;
    current.refreshing = true;
    clearTimeout(current.qrTimer);
    try {
      const { Api } = gramjs();
      let result = await current.client.invoke(
        new Api.auth.ExportLoginToken({ ...credentials(), exceptIds: [] }),
      );
      if (result?.className === 'auth.LoginTokenMigrateTo') {
        await current.client._switchDC(result.dcId);
        result = await current.client.invoke(
          new Api.auth.ImportLoginToken({ token: result.token }),
        );
      }
      if (pending !== current) return;
      if (result?.className === 'auth.LoginTokenSuccess') {
        await finish(current);
        return;
      }
      if (result?.className !== 'auth.LoginToken') throw failure(502, 'TELEGRAM_REJECTED');
      const expiresAt = Number(result.expires) * 1000;
      current.qr = {
        url: 'tg://login?token=' + Buffer.from(result.token).toString('base64url'),
        expiresAt,
      };
      const wait = Math.min(Math.max(expiresAt - Date.now() - 3000, 5000), 60_000);
      current.qrTimer = setTimeout(() => void refreshQr(current), wait);
      current.qrTimer.unref?.();
    } catch (error) {
      if (pending !== current) return;
      if (error?.errorMessage === 'SESSION_PASSWORD_NEEDED') {
        // Scanned; the account has two-step verification, asked for as after a code.
        current.step = 'password';
        current.qr = null;
        return;
      }
      if (rethrow) throw error;
      try {
        signInError(error);
      } catch (mapped) {
        lastError = mapped.code;
      }
      await drop();
    } finally {
      current.refreshing = false;
    }
  }

  return {
    status,
    store,

    /**
     * Sign-in by QR code, for when a login code does not arrive: the owner
     * scans it in Telegram on the phone (Settings → Devices → Link Desktop
     * Device) and no code is sent at all.
     */
    beginQr() {
      return exclusive(async () => {
        if (store.exists()) throw failure(409, 'TELEGRAM_CONNECTED');
        await drop();
        lastError = null;
        const next = client('', config);
        const current = { client: next, step: 'qr', qr: null, timer: null, qrTimer: null };
        try {
          await next.connect();
          next.addEventHandler?.((update) => {
            if (update?.className === 'UpdateLoginToken' && pending === current)
              void refreshQr(current);
          });
          current.timer = setTimeout(() => {
            if (pending !== current) return;
            lastError = 'TELEGRAM_QR_EXPIRED';
            void drop();
          }, SIGN_IN_TTL_MS);
          current.timer.unref?.();
          pending = current;
          await refreshQr(current, true);
        } catch (error) {
          if (pending === current) await drop();
          else await next.destroy().catch(() => {});
          signInError(error);
        }
        return reply();
      });
    },

    /** The QR code being shown, or null. */
    qr: () => (pending?.step === 'qr' ? pending.qr : null),

    /** Why the last QR sign-in ended without connecting; cleared once read. */
    takeError() {
      const error = lastError;
      lastError = null;
      return error;
    },

    /**
     * Step 1: Telegram sends a login code, usually as a message in the
     * account's Telegram apps, sometimes by SMS, call or email. auth.sendCode
     * is called directly, not through GramJS's sendCode, because that drops
     * where the code went, and an emailed code needs a different sign-in call.
     */
    begin(phoneNumber) {
      const phone = telegramPhone(phoneNumber);
      return exclusive(async () => {
        if (store.exists()) throw failure(409, 'TELEGRAM_CONNECTED');
        await drop();
        const next = client('', config);
        try {
          await next.connect();
          const { Api } = gramjs();
          const request = () =>
            next.invoke(
              new Api.auth.SendCode({
                phoneNumber: phone,
                ...credentials(),
                settings: new Api.CodeSettings({}),
              }),
            );
          // AUTH_RESTART asks for the request again, as GramJS's own sendCode does.
          const sent = await request().catch((error) => {
            if (error?.errorMessage === 'AUTH_RESTART') return request();
            throw error;
          });
          const delivery = codeDelivery(sent);
          if (typeof sent?.phoneCodeHash !== 'string' || !sent.phoneCodeHash)
            throw failure(502, 'TELEGRAM_REJECTED');
          const timer = setTimeout(() => void drop(), SIGN_IN_TTL_MS);
          timer.unref?.();
          pending = {
            client: next,
            phone,
            hash: sent.phoneCodeHash,
            step: 'code',
            delivery,
            timer,
          };
        } catch (error) {
          await next.destroy().catch(() => {});
          signInError(error);
        }
        return reply();
      });
    },

    /** Where the awaited code went, or null when none is awaited. */
    delivery: () => (pending?.step === 'code' ? pending.delivery : null),

    /** Asks Telegram to send the code another way (the `next` of the current delivery). */
    resend() {
      return exclusive(async () => {
        const current = pending;
        if (!current || current.step !== 'code') throw failure(409, 'TELEGRAM_NO_SIGN_IN');
        try {
          const { Api } = gramjs();
          const sent = await current.client.invoke(
            new Api.auth.ResendCode({ phoneNumber: current.phone, phoneCodeHash: current.hash }),
          );
          const delivery = codeDelivery(sent);
          if (typeof sent?.phoneCodeHash === 'string' && sent.phoneCodeHash)
            current.hash = sent.phoneCodeHash;
          current.delivery = delivery;
        } catch (error) {
          const message = String(error?.errorMessage ?? '');
          if (message === 'PHONE_CODE_EXPIRED') await drop();
          signInError(error);
        }
        return reply();
      });
    },

    /** Step 2: the login code. A wrong code can be retried; an expired one restarts the flow. */
    code(value) {
      const code = typeof value === 'string' ? value.replace(/[\s-]/g, '') : '';
      if (!/^\d{3,10}$/.test(code)) throw failure(400, 'TELEGRAM_CODE_INVALID');
      return exclusive(async () => {
        const current = pending;
        if (!current || current.step !== 'code') throw failure(409, 'TELEGRAM_NO_SIGN_IN');
        try {
          const { Api } = gramjs();
          // A code sent by email goes in email_verification, not phone_code.
          const result = await current.client.invoke(
            new Api.auth.SignIn({
              phoneNumber: current.phone,
              phoneCodeHash: current.hash,
              ...(current.delivery?.via === 'email'
                ? { emailVerification: new Api.EmailVerificationCode({ code }) }
                : { phoneCode: code }),
            }),
          );
          // This flow never creates accounts.
          if (result?.className === 'auth.AuthorizationSignUpRequired')
            throw Object.assign(new Error('PHONE_NUMBER_UNOCCUPIED'), {
              errorMessage: 'PHONE_NUMBER_UNOCCUPIED',
            });
        } catch (error) {
          if (error?.errorMessage === 'SESSION_PASSWORD_NEEDED') {
            current.step = 'password';
            return reply();
          }
          const message = String(error?.errorMessage ?? '');
          if (
            !/^(?:PHONE|EMAIL)_CODE_(?:INVALID|EMPTY)$/.test(message) &&
            telegramError(error).code !== 'TELEGRAM_FLOOD_WAIT'
          )
            await drop();
          signInError(error);
        }
        await finish(current);
        return { status: status() };
      });
    },

    /** Step 3, for accounts with two-step verification. A wrong password can be retried. */
    password(value) {
      if (typeof value !== 'string' || !value.length || value.length > 256)
        throw failure(400, 'TELEGRAM_PASSWORD_INVALID');
      return exclusive(async () => {
        const current = pending;
        if (!current || current.step !== 'password') throw failure(409, 'TELEGRAM_NO_SIGN_IN');
        let rejected;
        try {
          await current.client.signInWithPassword(credentials(), {
            password: async () => value,
            // GramJS would otherwise loop asking again; stop on the first error and report it.
            onError: async (error) => {
              rejected = error;
              return true;
            },
          });
        } catch (error) {
          const cause = rejected ?? error;
          const message = String(cause?.errorMessage ?? '');
          if (
            !/^PASSWORD_(?:HASH_INVALID|MISSING)$/.test(message) &&
            telegramError(cause).code !== 'TELEGRAM_FLOOD_WAIT'
          )
            await drop();
          signInError(cause);
        }
        await finish(current);
        return { status: status() };
      });
    },

    cancel() {
      return exclusive(async () => {
        await drop();
        return { status: status() };
      });
    },

    /**
     * Ends the session on Telegram (auth.logOut), then deletes it here. When
     * Telegram cannot be reached the local copy is still deleted and
     * `loggedOut` is false, so the owner can end it under Devices.
     */
    disconnect() {
      return exclusive(async () => {
        await drop();
        const session = store.read();
        if (!session) {
          store.remove();
          return { status: status(), loggedOut: false };
        }
        await beforeLogout?.();
        let loggedOut = false;
        const current = client(session, config);
        try {
          await current.connect();
          const { Api } = gramjs();
          await current.invoke(new Api.auth.LogOut());
          loggedOut = true;
        } catch (error) {
          // An already revoked session counts as logged out.
          loggedOut = telegramError(error).auth === true;
        } finally {
          await current.destroy().catch(() => {});
        }
        store.remove();
        return { status: status(), loggedOut };
      });
    },

    close: drop,
  };
}

/** Shortens to `limit` UTF-16 units without splitting a surrogate pair. */
function clip(text, limit) {
  if (text.length <= limit) return text;
  let cut = Math.max(0, limit - 1);
  if (cut > 0 && /[\uD800-\uDBFF]/.test(text[cut - 1])) cut--;
  return text.slice(0, cut) + '…';
}

/**
 * "Name (@handle)" on the first line and where the file came from on the
 * second, within Telegram's caption limit.
 */
function captionFor({ personName, handle, sourceUrl, fileName }) {
  const name = typeof personName === 'string' ? personName.trim() : '';
  const at =
    typeof handle === 'string' && handle.trim() ? '@' + handle.trim().replace(/^@/, '') : '';
  const who = name && at && name.replace(/^@/, '') !== at.slice(1) ? `${name} (${at})` : at || name;
  const source = (typeof sourceUrl === 'string' && sourceUrl.trim()) || fileName || '';
  return clip([who, source].filter(Boolean).join('\n'), TELEGRAM_CAPTION_LIMIT);
}

/** Top-level MP4 boxes as {type, at, length}, without reading the media data. */
async function mp4Boxes(handle, size) {
  const header = Buffer.alloc(16);
  const boxes = [];
  for (let at = 0; at + 8 <= size && boxes.length < 64;) {
    await handle.read(header, 0, 16, at);
    let length = header.readUInt32BE(0);
    let body = 8;
    if (length === 1) {
      length = Number(header.readBigUInt64BE(8));
      body = 16;
    } else if (length === 0) length = size - at;
    if (length < body) break;
    boxes.push({ type: header.toString('latin1', 4, 8), at, length, body });
    at += length;
  }
  return boxes;
}

/**
 * Duration and picture size from an MP4's moov box, so Telegram shows the
 * right player, and whether moov comes before mdat, which streaming needs.
 */
async function mp4Info(file) {
  let handle;
  try {
    handle = await fsp.open(file, 'r');
    const { size } = await handle.stat();
    const top = await mp4Boxes(handle, size);
    if (!top.some((box) => box.type === 'ftyp')) return undefined;
    const moovBox = top.find((box) => box.type === 'moov');
    const mdatBox = top.find((box) => box.type === 'mdat');
    if (!moovBox || moovBox.length - moovBox.body > MOOV_LIMIT) return undefined;
    const streamable = !mdatBox || moovBox.at < mdatBox.at;
    const moov = Buffer.alloc(moovBox.length - moovBox.body);
    await handle.read(moov, 0, moov.length, moovBox.at + moovBox.body);
    const boxes = (buf) => {
      const out = [];
      for (let at = 0; at + 8 <= buf.length;) {
        const length = buf.readUInt32BE(at);
        if (length < 8 || at + length > buf.length) break;
        out.push({
          type: buf.toString('latin1', at + 4, at + 8),
          body: buf.subarray(at + 8, at + length),
        });
        at += length;
      }
      return out;
    };
    let duration = 0;
    let w = 0;
    let h = 0;
    for (const item of boxes(moov)) {
      if (item.type === 'mvhd' && item.body.length >= 32) {
        const v1 = item.body[0] === 1;
        const scale = item.body.readUInt32BE(v1 ? 20 : 12);
        const length = v1 ? Number(item.body.readBigUInt64BE(24)) : item.body.readUInt32BE(16);
        if (scale) duration = Math.round(length / scale);
      }
      if (item.type === 'trak' && !w) {
        const tkhd = boxes(item.body).find((child) => child.type === 'tkhd');
        if (tkhd && tkhd.body.length >= 84) {
          w = Math.round(tkhd.body.readUInt32BE(tkhd.body.length - 8) / 65536);
          h = Math.round(tkhd.body.readUInt32BE(tkhd.body.length - 4) / 65536);
        }
      }
    }
    return { streamable, video: w && h ? { duration, w, h } : undefined };
  } catch {
    return undefined;
  } finally {
    await handle?.close();
  }
}

/** Remuxes a video into a faststart MP4 without re-encoding. Resolves to true on success. */
function ffmpegRemux(source, target) {
  return new Promise((resolve) => {
    execFile(
      'ffmpeg',
      [
        '-v',
        'error',
        '-y',
        '-i',
        source,
        '-map',
        '0:v:0',
        '-map',
        '0:a?',
        '-c',
        'copy',
        '-movflags',
        '+faststart',
        '-f',
        'mp4',
        target,
      ],
      { timeout: REMUX_TIMEOUT_MS },
      (error) => resolve(!error),
    );
  });
}

async function readHead(file, length) {
  const handle = await fsp.open(file, 'r');
  try {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

/** Only real JPEG and PNG data within 10 MiB goes as a compressed photo. */
async function isPhoto(file, size) {
  if (size > TELEGRAM_PHOTO_LIMIT) return false;
  const head = await readHead(file, 8);
  const jpeg = head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff;
  const png = head
    .subarray(0, 8)
    .equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  return jpeg || png;
}

/**
 * The input peer for a destination. A numeric chat id is only known to a
 * connection once it has seen the chat, so on a fresh connection the dialog
 * list is fetched once (which caches every chat's access hash) and the id
 * looked up again; an id that still is not found fails as TELEGRAM_DESTINATION.
 */
async function peerFor(client, destination) {
  if (!/^-?\d+$/.test(destination)) return destination;
  try {
    return await client.getInputEntity(destination);
  } catch {
    await client.getDialogs({});
    return client.getInputEntity(destination);
  }
}

/**
 * A dialog the account can post files to, as {id, title, kind}, or null.
 * Saved Messages is 'me'. Broadcast channels need the creator or an admin
 * who may post; groups refuse members who may not send media.
 */
function postableChat(dialog) {
  const entity = dialog?.entity;
  const type = entity?.className;
  const id = String(dialog?.id ?? '');
  const title = clip(String(dialog?.title ?? '').trim(), 128) || id;
  if (type === 'User') {
    if (entity.self) return { id: 'me', title: 'Saved Messages', kind: 'saved' };
    if (entity.deleted) return null;
    return validDestination(id) ? { id, title, kind: 'user' } : null;
  }
  const admin = Boolean(entity?.creator || entity?.adminRights);
  let kind;
  if (type === 'Chat') {
    if (entity.left || entity.deactivated || entity.migratedTo) return null;
    if (!admin && entity.defaultBannedRights?.sendMedia) return null;
    kind = 'group';
  } else if (type === 'Channel') {
    if (entity.left) return null;
    if (!entity.megagroup) {
      if (!entity.creator && !entity.adminRights?.postMessages) return null;
      kind = 'channel';
    } else {
      if (entity.bannedRights?.sendMedia) return null;
      if (!admin && entity.defaultBannedRights?.sendMedia) return null;
      kind = 'group';
    }
  } else return null;
  return validDestination(id) ? { id, title, kind } : null;
}

/**
 * Runs `work(progress)` and rejects once it has neither finished nor called
 * `progress` for `ms`, or for `extra` ms more when it says so. When GramJS
 * cannot restore a lost connection, it gives up without rejecting what was
 * waiting: an upload then never ends (RC-203).
 */
function withoutStalling(work, { ms, signal }) {
  return new Promise((resolve, reject) => {
    let timer;
    let settled = false;
    const settle = (how) => (value) => {
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
      how(value);
    };
    const stop = () => settle(reject)(failure(503, 'TELEGRAM_STOPPED'));
    const progress = (extra = 0) => {
      clearTimeout(timer);
      if (settled) return;
      timer = setTimeout(
        () => settle(reject)(Object.assign(new Error('no progress'), { stalled: true })),
        ms + extra,
      );
    };
    if (signal.aborted) return stop();
    signal.addEventListener('abort', stop, { once: true });
    progress();
    // What comes of it after that is ignored, also an error.
    Promise.resolve(progress).then(work).then(settle(resolve), settle(reject));
  });
}

/** GramJS answers false when it could not connect, and sending then waits for ever. */
async function openConnection(client) {
  if ((await client.connect()) === false) throw new Error('Could not connect');
}

/** Sends one message through GramJS: a single file, or an album of up to 10. */
async function deliver(client, destination, message, progress) {
  const { Api } = gramjs();
  const { CustomFile } = require('telegram/client/uploads');
  const files = message.files.map((file) => new CustomFile(file.name, file.size, file.path));
  const single = files.length === 1;
  const attributes = message.files.map((file) =>
    file.video
      ? [new Api.DocumentAttributeVideo({ ...file.video, supportsStreaming: true })]
      : undefined,
  );
  const params = {
    file: single ? files[0] : files,
    caption: single ? message.files[0].caption : message.files.map((file) => file.caption),
    // parseMode false sends captions verbatim.
    parseMode: false,
    forceDocument: message.kind === 'documents',
    supportsStreaming: message.files.some((file) => file.kind === 'video'),
    workers: TELEGRAM_UPLOAD_WORKERS,
    progressCallback: () => progress(),
  };
  if (single ? attributes[0] : attributes.some(Boolean))
    params.attributes = single ? attributes[0] : attributes;
  await client.sendFile(await peerFor(client, destination), params);
}

const defaultSleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const stop = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', stop);
      resolve();
    }, ms);
    signal.addEventListener('abort', stop, { once: true });
  });

/** A job as the API shows it: counts and codes, never file names or captions. */
function present(job) {
  return {
    id: job.id,
    status: job.status,
    code: job.code || null,
    total: job.items.length,
    sent: job.sent.length,
    skipped: job.skipped.length,
    alreadySent: job.alreadySent || 0,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
  };
}

/**
 * Sends library media to the operator-pinned chat as the signed-in user. One
 * job uploads at a time. Each job is kept in the `telegram-jobs` namespace and
 * records which files Telegram accepted, so a retry never re-sends them and a
 * restart resumes queued jobs where they stopped. Every file Telegram accepted
 * is also remembered in `telegram-sent`, so sending it again is skipped.
 *
 * server.js supplies `locate(url)`, which returns {path, kind: 'image'|'video'}
 * for a library file or null when it is gone, and `captions(urls)`, which
 * returns one caption per url (read when the files are sent, so a rename
 * made meanwhile is used).
 */
function createTelegramUploads({
  config,
  account,
  client,
  store,
  locate,
  // Checked for auto-send jobs right before each file goes out (RC-115).
  isVaulted = () => false,
  captions,
  spoolDir,
  remux = ffmpegRemux,
  sleep = defaultSleep,
  backoffMs = 2000,
  stallMs = STALL_MS,
  closeMs = CLOSE_MS,
  now = () => Date.now(),
  log = () => {},
}) {
  let running;
  // Set when work arrives while the loop is finishing, so it runs once more.
  let again = false;
  let stopped = false;
  let abort = new AbortController();
  let connection;
  // Hears about waits that Telegram asks for during the send that is running.
  let onThrottled = () => {};
  // The chat list (RC-118): {chats, fetchedAt, session}, and the fetch in flight.
  let chatCache;
  let chatFetch;

  const jobs = () => store.listAll(JOBS);
  const save = (job) => {
    job.updatedAt = now();
    store.set(JOBS, job, job.id);
    return job;
  };

  // Closing a connection that is already lost can hang as well.
  async function close(current) {
    let timer;
    const late = new Promise((resolve) => (timer = setTimeout(resolve, closeMs)));
    await Promise.race([current.destroy().catch(() => {}), late]);
    clearTimeout(timer);
  }

  async function release() {
    const current = connection;
    connection = undefined;
    if (current) await close(current);
  }

  async function connect() {
    if (connection) return connection;
    const session = account.store.read();
    if (!session) throw failure(409, 'TELEGRAM_NOT_CONNECTED');
    // Kept from the start, so that release() also closes one that never connects.
    const next = client(session, config, { onThrottled: (seconds) => onThrottled(seconds) });
    connection = next;
    try {
      await openConnection(next);
    } catch (error) {
      if (connection === next) await release();
      throw error;
    }
    if (connection !== next) throw new Error('This connection was given up');
    return next;
  }

  /** One send with up to TELEGRAM_RETRIES retries, waiting out FLOOD_WAIT or backing off exponentially. */
  async function send(message, destination) {
    for (let attempt = 0; ; attempt++) {
      if (stopped) throw failure(503, 'TELEGRAM_STOPPED');
      const startedAt = now();
      let waits = 0;
      let longest = 0;
      try {
        await withoutStalling(
          async (progress) => {
            onThrottled = (seconds) => {
              waits++;
              longest = Math.max(longest, seconds);
              progress(seconds * 1000);
            };
            return deliver(await connect(), destination, message, progress);
          },
          { ms: stallMs, signal: abort.signal },
        );
        return;
      } catch (error) {
        const mapped = telegramError(error);
        if (error?.stalled) log({ event: 'telegram.stalled', code: mapped.code });
        if (!mapped.retry || attempt >= TELEGRAM_RETRIES) throw error;
        if (mapped.wait !== undefined && mapped.wait > FLOOD_WAIT_LIMIT) throw error;
        // A dropped connection is rebuilt for the next attempt.
        if (mapped.wait === undefined) await release();
        const delay =
          mapped.wait !== undefined ? (mapped.wait + 1) * 1000 : backoffMs * 2 ** attempt;
        await sleep(delay, abort.signal).catch(() => {
          throw failure(503, 'TELEGRAM_STOPPED');
        });
      } finally {
        onThrottled = () => {};
        if (waits) {
          const megabytes = message.files.reduce((sum, { size }) => sum + size, 0) / 1e6;
          const took = Math.round((now() - startedAt) / 1000);
          log({
            event: 'telegram.throttled',
            code: `Telegram asked ${waits} time(s) to wait, up to ${longest} s, in ${took} s for ${megabytes.toFixed(0)} MB`,
          });
        }
      }
    }
  }

  /** What one file goes as, or a skip code. Videos that cannot stream are remuxed into the spool. */
  async function prepare(item, caption, spooled, auto) {
    // An automatic send never takes a file that has become a Vault item since it was queued.
    if (auto && isVaulted(item.url)) return { skip: 'VAULTED' };
    const found = locate(item.url);
    if (!found) return { skip: 'NOT_FOUND' };
    return prepareFile(found, { url: item.url, caption }, spooled);
  }

  async function prepareFile(found, fields, spooled) {
    let stat;
    try {
      stat = await fsp.stat(found.path);
    } catch {
      return { skip: 'NOT_FOUND' };
    }
    if (!stat.isFile() || stat.size === 0) return { skip: 'NOT_FOUND' };
    const ext = path.extname(found.path).toLowerCase();
    const base = { ...fields, name: found.name || path.basename(found.path) };
    if (found.kind === 'video' && VIDEO_EXTS.has(ext)) {
      let file = found.path;
      let info = MP4_EXTS.has(ext) ? await mp4Info(file) : undefined;
      if (!info?.streamable) {
        const target = path.join(spoolDir, `${crypto.randomUUID()}.mp4`);
        spooled.push(target);
        if (!(await remux(file, target))) return { skip: 'UNSUPPORTED' };
        file = target;
        info = await mp4Info(file);
        if (!info?.streamable) return { skip: 'UNSUPPORTED' };
      }
      const size = (await fsp.stat(file)).size;
      if (size > TELEGRAM_FILE_LIMIT) return { skip: 'TELEGRAM_TOO_LARGE' };
      return {
        ...base,
        kind: 'video',
        path: file,
        size,
        name: base.name.replace(/\.[^.]+$/, '') + '.mp4',
        video: info.video,
      };
    }
    if (stat.size > TELEGRAM_FILE_LIMIT) return { skip: 'TELEGRAM_TOO_LARGE' };
    const photo = found.kind === 'image' && (await isPhoto(found.path, stat.size));
    return { ...base, kind: photo ? 'photo' : 'document', path: found.path, size: stat.size };
  }

  /**
   * Photos and videos share albums; other files go in albums of documents,
   * since Telegram does not mix the two. Albums are cut in the job's order,
   * each holding up to 10 files.
   */
  function albums(items) {
    const media = items.filter((item) => item.kind !== 'document');
    const documents = items.filter((item) => item.kind === 'document');
    const out = [];
    for (const [kind, list] of [
      ['media', media],
      ['documents', documents],
    ])
      for (let at = 0; at < list.length; at += TELEGRAM_ALBUM_SIZE)
        out.push({ kind, files: list.slice(at, at + TELEGRAM_ALBUM_SIZE) });
    return out;
  }

  async function upload(job) {
    job.status = 'uploading';
    job.code = null;
    job.attempts = (job.attempts || 0) + 1;
    save(job);
    const done = new Set([...job.sent, ...job.skipped.map((item) => item.url)]);
    // Jobs from before RC-118 have no destination and go where they always did.
    const destination = job.destination || config.destination;
    try {
      const remaining = job.items.filter((item) => !done.has(item.url));
      // Files are prepared one album's worth at a time, so at most 10 remuxed copies are spooled at once.
      for (let at = 0; at < remaining.length; at += TELEGRAM_ALBUM_SIZE) {
        if (stopped) return;
        const spooled = [];
        try {
          const ready = [];
          const chunk = remaining.slice(at, at + TELEGRAM_ALBUM_SIZE);
          const text = captions(chunk.map((item) => item.url));
          for (const [index, item] of chunk.entries()) {
            const prepared = await prepare(item, text[index] || '', spooled, job.auto);
            if (prepared.skip) job.skipped.push({ url: item.url, code: prepared.skip });
            else ready.push(prepared);
          }
          for (const album of albums(ready)) {
            if (stopped) return;
            try {
              await send(album, destination);
            } catch (error) {
              // Telegram refuses some images as photos (dimensions, ratio); the same files then go as documents.
              if (telegramError(error).code !== 'TELEGRAM_PHOTO_REJECTED') throw error;
              const photos = album.files.filter((file) => file.kind === 'photo');
              const rest = album.files.filter((file) => file.kind !== 'photo');
              if (rest.length) await send({ kind: 'media', files: rest }, destination);
              for (const group of albums(photos.map((file) => ({ ...file, kind: 'document' }))))
                await send(group, destination);
            }
            for (const file of album.files) {
              job.sent.push(file.url);
              store.set(SENT, { sentAt: now(), jobId: job.id }, file.url);
            }
            save(job);
          }
          save(job);
        } finally {
          await Promise.all(spooled.map((file) => fsp.rm(file, { force: true })));
        }
      }
      if (stopped) return;
      job.status = job.sent.length ? 'done' : 'failed';
      job.code = job.sent.length ? null : job.skipped[0]?.code || 'NOT_FOUND';
      save(job);
    } catch (error) {
      if (stopped) return;
      const mapped = telegramError(error);
      if (mapped.auth) {
        // The session no longer works (revoked under Devices, or used elsewhere): sign in again.
        await release();
        account.store.remove();
      }
      job.status = 'failed';
      job.code = mapped.code;
      save(job);
      log({ event: 'telegram.uploadFailed', code: mapped.code });
    }
  }

  /**
   * Sends one file of sendFiles(). Returns null when the next one can go, or the
   * code of a problem that it would run into too.
   */
  async function sendSingle(file, { destination, onSent, onFailed }) {
    const spooled = [];
    let refused = null;
    try {
      const prepared = await prepareFile(file, { caption: file.caption }, spooled);
      if (prepared.skip) refused = prepared.skip;
      else await send({ kind: 'media', files: [prepared] }, destination);
    } catch (error) {
      if (stopped) return 'TELEGRAM_STOPPED';
      const mapped = telegramError(error);
      if (mapped.auth) {
        await release();
        account.store.remove();
      }
      if (!fs.existsSync(file.path)) refused = 'NOT_FOUND';
      else if (FILE_PROBLEMS.has(mapped.code)) refused = mapped.code;
      else return mapped.code;
    } finally {
      await Promise.all(spooled.map((target) => fsp.rm(target, { force: true })));
    }
    if (refused) onFailed(file, refused);
    else onSent(file);
    return null;
  }

  function kick() {
    if (stopped) return;
    if (running) {
      again = true;
      return;
    }
    again = false;
    running = (async () => {
      try {
        for (;;) {
          if (stopped) return;
          const next = jobs()
            .filter((job) => job.status === 'queued')
            .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))[0];
          if (!next) return;
          await upload(next);
        }
      } finally {
        // The connection is held only while there is work.
        await release();
      }
    })()
      .catch(() => log({ event: 'telegram.uploadFailed', code: 'STORAGE' }))
      .finally(() => {
        running = undefined;
        if (again) kick();
      });
  }

  return {
    async start() {
      stopped = false;
      abort = new AbortController();
      const cutoff = now() - JOB_RETENTION_MS;
      for (const job of jobs()) {
        if (job.status === 'uploading') save({ ...job, status: 'queued' });
        else if (['done', 'failed'].includes(job.status) && job.updatedAt < cutoff)
          store.remove(JOBS, job.id);
      }
      await fsp.rm(spoolDir, { recursive: true, force: true });
      await fsp.mkdir(spoolDir, { recursive: true, mode: 0o700 });
      kick();
    },
    async stop() {
      stopped = true;
      abort.abort();
      while (running) await running;
      await release();
    },
    async idle() {
      while (running) await running;
    },
    release,

    /**
     * Sends files that belong to no job, one message each, for a caller that
     * remembers itself what was sent. `next` returns {path, kind, name, caption}
     * or null at the end; `onSent` and `onFailed` get that file back, the latter
     * with a code. Jobs share the connection: this waits for those that run, and
     * ends early when one arrives. Resolves to null, or to the code of a problem
     * that is not about one file.
     */
    async sendFiles({ next, ...options }) {
      while (running) await running;
      if (stopped) return 'TELEGRAM_STOPPED';
      if (!account.store.exists()) return 'TELEGRAM_NOT_CONNECTED';
      let code = null;
      let failed = null;
      running = (async () => {
        try {
          while (!code && !stopped && !again) {
            const file = next();
            if (!file) break;
            code = await sendSingle(file, options);
          }
        } catch (error) {
          failed = error;
        } finally {
          await release();
        }
      })().finally(() => {
        running = undefined;
        if (again) kick();
      });
      await running;
      if (failed) throw failed;
      return code;
    },

    job(id) {
      const job = typeof id === 'string' ? store.get(JOBS, id) : undefined;
      return job ? present(job) : undefined;
    },
    recent(limit = 10) {
      return jobs()
        .sort((a, b) => b.createdAt - a.createdAt)
        .slice(0, limit)
        .map(present);
    },

    /**
     * The chats the signed-in account can post to (RC-118), Saved Messages
     * first, fetched on a connection of its own and reused for 5 minutes (or
     * until the session changes). `refresh` fetches them again.
     */
    async chats({ refresh = false } = {}) {
      const session = account.store.read();
      if (!session) throw failure(409, 'TELEGRAM_NOT_CONNECTED');
      if (!refresh && chatCache?.session === session && now() - chatCache.fetchedAt < CHATS_TTL_MS)
        return { chats: chatCache.chats, fetchedAt: chatCache.fetchedAt };
      chatFetch ??= (async () => {
        const current = client(session, config);
        try {
          const dialogs = await withoutStalling(
            async () => {
              await openConnection(current);
              return current.getDialogs({});
            },
            { ms: stallMs, signal: abort.signal },
          );
          const found = [];
          for (const dialog of dialogs) {
            const chat = postableChat(dialog);
            if (chat && !found.some((other) => other.id === chat.id)) found.push(chat);
          }
          const chats = [
            { id: 'me', title: 'Saved Messages', kind: 'saved' },
            ...found.filter((chat) => chat.id !== 'me'),
          ];
          chatCache = { chats, fetchedAt: now(), session };
          return chatCache;
        } catch (error) {
          if (error?.publicError) throw error;
          const mapped = telegramError(error);
          if (mapped.code === 'TELEGRAM_FLOOD_WAIT')
            throw failure(429, 'TELEGRAM_FLOOD_WAIT', { seconds: mapped.wait });
          if (mapped.auth) {
            await release();
            account.store.remove();
            throw failure(409, 'TELEGRAM_AUTH');
          }
          throw failure(502, mapped.retry ? 'TELEGRAM_UNREACHABLE' : 'TELEGRAM_REJECTED');
        } finally {
          await close(current);
        }
      })().finally(() => {
        chatFetch = undefined;
      });
      const result = await chatFetch;
      return { chats: result.chats, fetchedAt: result.fetchedAt };
    },

    /**
     * Queues the given library urls as one job. Synchronous between the
     * checks and the write, so two requests cannot queue the same file. The
     * same requestKey returns the job it created. Files already sent, or
     * queued in another job, are left out and counted as alreadySent.
     * `destination` (RC-118) is the chat this job goes to, kept with the job
     * so retries and restarts use it; without one, the configured chat.
     */
    enqueue(urls, requestKey, { auto = false, destination } = {}) {
      if (!Array.isArray(urls) || !urls.length || urls.length > TELEGRAM_SEND_LIMIT)
        throw failure(400, 'TELEGRAM_URLS_INVALID');
      if (destination != null && !validDestination(destination))
        throw failure(400, 'TELEGRAM_DESTINATION_INVALID');
      if (
        requestKey !== undefined &&
        (typeof requestKey !== 'string' || !/^[\w-]{8,64}$/.test(requestKey))
      )
        throw failure(400, 'TELEGRAM_REQUEST_KEY_INVALID');
      const all = jobs();
      if (requestKey) {
        const earlier = all.find((job) => job.requestKey === requestKey);
        if (earlier) return present(earlier);
      }
      const unique = [...new Set(urls)];
      for (const url of unique)
        if (typeof url !== 'string' || !locate(url)) throw failure(404, 'NOT_FOUND');
      if (!account.store.exists()) throw failure(409, 'TELEGRAM_NOT_CONNECTED');
      const active = new Set(
        all
          .filter((job) => job.status === 'queued' || job.status === 'uploading')
          .flatMap((job) => job.items.map((item) => item.url)),
      );
      const items = unique
        .filter((url) => !active.has(url) && !store.get(SENT, url))
        .map((url) => ({ url }));
      const at = now();
      const job = {
        id: crypto.randomUUID(),
        requestKey: requestKey || null,
        auto: auto === true,
        destination: destination ?? null,
        status: items.length ? 'queued' : 'done',
        code: null,
        items,
        sent: [],
        skipped: [],
        alreadySent: unique.length - items.length,
        attempts: 0,
        createdAt: at,
        updatedAt: at,
      };
      store.set(JOBS, job, job.id);
      if (items.length) queueMicrotask(kick);
      return present(job);
    },
  };
}

module.exports = {
  TELEGRAM_ALBUM_SIZE,
  TELEGRAM_CAPTION_LIMIT,
  TELEGRAM_FILE_LIMIT,
  TELEGRAM_PHOTO_LIMIT,
  TELEGRAM_RETRIES,
  TELEGRAM_SEND_LIMIT,
  captionFor,
  clip,
  createSessionStore,
  createTelegramAccount,
  createTelegramUploads,
  gramjsClient,
  watchThrottling,
  mp4Info,
  telegramConfig,
  telegramError,
  telegramPhone,
  validDestination,
};
