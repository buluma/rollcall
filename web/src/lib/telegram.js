// Send to Telegram (RC-114). Plain module: the root test suite imports it, so
// it must not import svelte, @sveltejs/kit or $app/*.
import { ApiError, getStoredToken, requestJson } from './rollcall-api.js';

/** @typedef {'disconnected' | 'codeSent' | 'qrWaiting' | 'passwordNeeded' | 'connected'} TelegramAccountStatus */
/** @typedef {{id: string, status: 'queued' | 'uploading' | 'done' | 'failed', code: string | null, total: number, sent: number, skipped: number, alreadySent: number, createdAt: number, updatedAt: number}} TelegramJob */
/** @typedef {{via: 'app' | 'sms' | 'call' | 'email' | 'fragment' | 'unknown', length: number | null, emailPattern: string | null, next: 'sms' | 'call' | 'fragment' | null}} TelegramDelivery */
/** @typedef {{id: string, title: string, kind: 'saved' | 'user' | 'group' | 'channel'}} TelegramChat */
/** @typedef {{configured: false} | {configured: true, account: TelegramAccountStatus, delivery: TelegramDelivery | null, qr: {url: string, expiresAt: number} | null, error: string | null, destination: string, vaultLocked: boolean, jobs: TelegramJob[]}} TelegramStatus */

/** The server sends at most this many files per request; larger selections go in several. */
export const TELEGRAM_SEND_LIMIT = 500;

/**
 * @param {string | null | undefined} code
 * @param {{seconds?: unknown}} [details]
 */
export function telegramMessage(code, details) {
  switch (code) {
    case 'TELEGRAM_PHONE_INVALID':
      return 'Telegram did not accept this phone number. Use the full number with its country code.';
    case 'TELEGRAM_NO_ACCOUNT':
      return 'There is no Telegram account for this phone number.';
    case 'TELEGRAM_CODE_INVALID':
      return 'That code is not right. Enter it again.';
    case 'TELEGRAM_CODE_EXPIRED':
      return 'The code expired. Start signing in again.';
    case 'TELEGRAM_PASSWORD_INVALID':
      return 'That two-step verification password is not right.';
    case 'TELEGRAM_NO_SIGN_IN':
      return 'The sign-in timed out. Start again.';
    case 'TELEGRAM_FLOOD_WAIT': {
      const seconds = Number(details?.seconds);
      return Number.isFinite(seconds) && seconds > 0
        ? `Telegram asks to wait ${seconds} s before trying again.`
        : 'Telegram is limiting requests. Try again later.';
    }
    case 'TELEGRAM_API_ID_INVALID':
      return 'The server’s Telegram app credentials are not valid.';
    case 'TELEGRAM_EMAIL_SETUP_REQUIRED':
      return 'Telegram wants a login email on this account before it sends a code. Add one in the Telegram app under Settings → Privacy and Security → Login Email, then try again.';
    case 'TELEGRAM_QR_EXPIRED':
      return 'The QR sign-in timed out. Start it again.';
    case 'TELEGRAM_NO_OTHER_METHOD':
      return 'Telegram has no other way to send the code. Use the code already sent, or wait and start again.';
    case 'TELEGRAM_BUSY':
      return 'The previous Telegram step is still running.';
    case 'TELEGRAM_CONNECTED':
      return 'Telegram is already connected.';
    case 'TELEGRAM_NOT_CONNECTED':
      return 'Connect Telegram in Maintenance first.';
    case 'TELEGRAM_AUTH':
      return 'The Telegram session ended. Connect again in Maintenance.';
    case 'TELEGRAM_DESTINATION':
      return 'Telegram would not deliver to the chosen chat.';
    case 'TELEGRAM_TOO_LARGE':
      return 'The file is over Telegram’s 2000 MiB limit.';
    case 'TELEGRAM_PHOTO_REJECTED':
    case 'TELEGRAM_REJECTED':
      return 'Telegram refused the files.';
    case 'TELEGRAM_UNREACHABLE':
      return 'Telegram could not be reached.';
    case 'UNSUPPORTED':
      return 'The video could not be turned into a streamable MP4.';
    case 'NOT_FOUND':
      return 'The file is no longer in the library.';
    case 'PERSON_VAULTED':
      return 'People in the Vault are never sent to Telegram automatically.';
    case 'AUTO_SEND_INVALID':
      return 'Auto-send could not be changed.';
    case 'AUTO_SEND_OFF':
      return 'Switch auto-send on before picking a chat.';
    case 'TELEGRAM_DESTINATION_INVALID':
      return 'That chat is not one this Telegram account can post to.';
    case 'VAULT_LOCKED':
      return 'Unlock the Vault to send to Telegram.';
    default:
      return code || 'Sending to Telegram failed.';
  }
}

/** @param {unknown} error */
export function telegramErrorText(error) {
  return error instanceof ApiError
    ? telegramMessage(error.message)
    : /** @type {Error} */ (error)?.message || String(error);
}

/**
 * Where Telegram sent the login code, in words for the sign-in form.
 * @param {TelegramDelivery | null | undefined} delivery
 */
export function deliveryText(delivery) {
  const digits = delivery?.length ? `${delivery.length}-digit ` : '';
  switch (delivery?.via) {
    case 'app':
      return `Telegram sent a ${digits}code as a message from “Telegram” in your Telegram app (on any device where you are signed in), not by SMS.`;
    case 'sms':
      return `Telegram sent a ${digits}code by SMS.`;
    case 'call':
      return 'Telegram is calling your phone with the code.';
    case 'email':
      return `Telegram sent a ${digits}code to your login email${delivery.emailPattern ? ` (${delivery.emailPattern})` : ''}.`;
    case 'fragment':
      return `Telegram sent a ${digits}code through Fragment, to the anonymous number’s page.`;
    default:
      return 'Telegram sent a login code. Check your Telegram apps, SMS and email.';
  }
}

/** @param {TelegramDelivery['next']} next */
export function resendLabel(next) {
  return next === 'sms'
    ? 'Send by SMS instead'
    : next === 'call'
      ? 'Call me instead'
      : next === 'fragment'
        ? 'Send through Fragment instead'
        : '';
}

/** @returns {Promise<TelegramStatus | null>} null when the server cannot say. */
export async function fetchTelegramStatus() {
  // A plain fetch, not requestJson: this optional probe runs from always-mounted
  // components, and a 401 here must not sign the whole app out.
  try {
    const token = getStoredToken();
    const response = await fetch('/api/telegram/status', {
      credentials: 'same-origin',
      headers: token ? { 'X-Indexer-Token': token } : {},
    });
    return response.ok ? await response.json() : null;
  } catch {
    return null;
  }
}

/**
 * The chats the signed-in account can post to (RC-118), Saved Messages first.
 * @param {{refresh?: boolean}} [options]
 * @returns {Promise<{chats: TelegramChat[], fetchedAt: number, defaultDestination: string}>}
 */
export function fetchTelegramChats({ refresh = false } = {}) {
  return requestJson(`/api/telegram/chats${refresh ? '?refresh=1' : ''}`);
}

/**
 * A chat as the picker lists it, with what kind of chat it is.
 * @param {TelegramChat} chat
 */
export function chatLabel(chat) {
  /** @type {Record<string, string>} */
  const kinds = { user: 'person', group: 'group', channel: 'channel' };
  const kind = kinds[chat.kind];
  return kind ? `${chat.title} (${kind})` : chat.title;
}

/** True when the send action should be offered. */
export function canSendToTelegram(/** @type {TelegramStatus | null} */ status) {
  return Boolean(status?.configured && status.account === 'connected' && !status.vaultLocked);
}

function requestKey() {
  return (
    globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2, 12)}`
  );
}

/**
 * Queues the urls in requests of up to TELEGRAM_SEND_LIMIT. Each request has
 * its own key, so a retried request never queues the files twice.
 * @param {string[]} urls
 * @returns {Promise<{jobs: TelegramJob[], queued: number, alreadySent: number}>}
 */
export async function sendToTelegram(urls) {
  /** @type {TelegramJob[]} */
  const jobs = [];
  for (let at = 0; at < urls.length; at += TELEGRAM_SEND_LIMIT) {
    jobs.push(
      await requestJson('/api/telegram/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          urls: urls.slice(at, at + TELEGRAM_SEND_LIMIT),
          requestKey: requestKey(),
        }),
      }),
    );
  }
  return {
    jobs,
    queued: jobs.reduce((sum, job) => sum + job.total, 0),
    alreadySent: jobs.reduce((sum, job) => sum + (job.alreadySent || 0), 0),
  };
}

/** @param {{queued: number, alreadySent: number}} result */
export function sendSummary({ queued, alreadySent }) {
  const files = (/** @type {number} */ n) => `${n} file${n === 1 ? '' : 's'}`;
  if (!queued) return alreadySent ? `Already sent to Telegram.` : 'Nothing to send.';
  return `Sending ${files(queued)} to Telegram${alreadySent ? ` (${files(alreadySent)} already sent)` : ''}.`;
}

/** @param {TelegramJob} job */
export function jobSummary(job) {
  const when = new Date(job.createdAt).toLocaleString();
  const skipped = job.skipped ? `, ${job.skipped} skipped` : '';
  if (job.status === 'queued') return `${when}: ${job.total} queued`;
  if (job.status === 'uploading') return `${when}: sending ${job.sent}/${job.total}${skipped}`;
  if (job.status === 'done')
    return job.total ? `${when}: ${job.sent} sent${skipped}` : `${when}: already sent`;
  return `${when}: failed after ${job.sent}/${job.total}${skipped} — ${telegramMessage(job.code)}`;
}
