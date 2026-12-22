'use strict';

// Auto-send to Telegram (RC-115). A person can be opted in; every download
// whose TikTok handle belongs to an opted-in person is then queued for
// Telegram as soon as it lands, through the same queue as a manual send
// (lib/telegramUpload.js). The owner's rules:
//
// - Handle matches only. A file joins a person here by its @handle, never by
//   face clustering, so a clustering mistake cannot send a stranger's media.
// - Never the Vault. A vaulted person cannot be opted in, and a file that is
//   a Vault item is skipped even when its person is opted in (a background
//   send has no browser session to unlock the Vault with).
// - New files only. Switching it on sends nothing that is already there.
//
// Opt-ins are kept in the `telegram-auto-send` namespace keyed by person id.
// A person merged into another keeps the target's own setting.

const NAMESPACE = 'telegram-auto-send';

function failure(status, code) {
  return Object.assign(new Error(code), { status, code, publicError: true });
}

/**
 * @param {object} deps
 * @param {{get: Function, set: Function, remove: Function}} deps.store - sqliteStore-shaped.
 * @param {{enqueue: (urls: string[]) => object}} deps.uploads
 * @param {() => boolean} deps.connected - whether a Telegram session exists.
 * @param {(id: string) => boolean} deps.personExists
 * @param {(id: string) => boolean} deps.personVaulted
 * @param {(handles: string[]) => string[]} deps.personIdsForHandles
 * @param {(file: {url: string, sourceHandle?: string | null}) => string[]} deps.handlesFor - the
 *   post's author and source account handles.
 * @param {(url: string) => boolean} deps.isVaulted
 * @param {(entry: {event: string, code?: string, count?: number}) => void} [deps.log]
 */
function createTelegramAutoSend({
  store,
  uploads,
  connected,
  personExists,
  personVaulted,
  personIdsForHandles,
  handlesFor,
  isVaulted,
  log = () => {},
}) {
  const enabled = (id) => Boolean(typeof id === 'string' && id && store.get(NAMESPACE, id));

  return {
    /** {enabled, vaulted} for the person page. */
    setting(id) {
      if (!personExists(id)) throw failure(404, 'NOT_FOUND');
      return { enabled: enabled(id), vaulted: personVaulted(id) };
    },

    set(id, value) {
      if (typeof value !== 'boolean') throw failure(400, 'AUTO_SEND_INVALID');
      if (!personExists(id)) throw failure(404, 'NOT_FOUND');
      if (value && personVaulted(id)) throw failure(409, 'PERSON_VAULTED');
      if (value) store.set(NAMESPACE, { enabledAt: Date.now() }, id);
      else store.remove(NAMESPACE, id);
      return { enabled: value, vaulted: personVaulted(id) };
    },

    /**
     * The onDownloaded hook: `files` are one post's files. They go to Telegram
     * as one job when the post's handle belongs to an opted-in person. Never
     * throws, so a failure here cannot affect the download or its indexing.
     */
    onDownloaded(files) {
      try {
        if (!Array.isArray(files) || !files.length) return;
        const handles = [...new Set(files.flatMap((file) => handlesFor(file)))];
        const optedIn = personIdsForHandles(handles).some(enabled);
        if (!optedIn) return;
        const urls = files.map((file) => file.url).filter((url) => !isVaulted(url));
        if (urls.length < files.length)
          log({ event: 'telegram.autoSendSkippedVault', count: files.length - urls.length });
        if (!urls.length) return;
        if (!connected()) {
          log({ event: 'telegram.autoSendNotConnected', count: urls.length });
          return;
        }
        uploads.enqueue(urls);
      } catch (error) {
        log({
          event: 'telegram.autoSendFailed',
          code: typeof error?.code === 'string' ? error.code : 'ERROR',
        });
      }
    },
  };
}

module.exports = { createTelegramAutoSend };
