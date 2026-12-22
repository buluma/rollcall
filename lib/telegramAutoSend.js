'use strict';

// Auto-send to Telegram (RC-115). A person can be opted in; every download
// whose TikTok handle belongs to an opted-in person is then queued for
// Telegram once it has been indexed, through the same queue as a manual send
// (lib/telegramUpload.js). The owner's rules:
//
// - Handle matches only. A file joins a person here by its @handle, never by
//   face clustering, so a clustering mistake cannot send a stranger's media.
// - Never the Vault. A vaulted person cannot be opted in, and nothing is sent
//   for a post whose person is in the Vault or for a file that is a Vault
//   item (a background send has no browser session to unlock the Vault with).
// - New files only. Switching it on sends nothing that is already there.
//
// Why it may wait for indexing: indexing can move a file into the Vault when a
// vaulted person's face is in it (vaultStore.captureIndexedMedia). That can
// only happen while the Vault has people, so only then is a post first
// recorded as pending (`telegram-auto-pending`, keyed by its first url) and
// released once every file of it has been indexed; the Vault is checked
// again then, and once more by the upload worker before sending. With no
// people in the Vault the post goes straight away, since clustering a large
// library can take minutes or time out. A post whose indexing never finishes
// is not sent; leftovers older than PENDING_TTL_MS are dropped at startup,
// and the rest are released then if the Vault has no people.
//
// Opt-ins are kept in the `telegram-auto-send` namespace keyed by person id.
// A person merged into another keeps the target's own setting.
//
// Each opt-in may name the chat its posts go to (RC-118, ported from
// Hentai-Park HP-133): any chat the signed-in account can post to, picked
// from its dialog list, with no allow-list (the owner's decision). Without
// one, posts go to ROLLCALL_TELEGRAM_DESTINATION as before. The chat is
// stored with each queued job, so a retry keeps it. Switching auto-send off
// forgets the chat. A post that belongs to two opted-in people goes once, to
// the first of them that has a chat picked.

const NAMESPACE = 'telegram-auto-send';
const PENDING = 'telegram-auto-pending';
const PENDING_TTL_MS = 24 * 60 * 60_000;

function failure(status, code) {
  return Object.assign(new Error(code), { status, code, publicError: true });
}

/**
 * @param {object} deps
 * @param {{get: Function, set: Function, remove: Function, listAll: Function}} deps.store - sqliteStore-shaped.
 * @param {{enqueue: (urls: string[], requestKey?: string, options?: {auto?: boolean}) => object}} deps.uploads
 * @param {() => boolean} deps.connected - whether a Telegram session exists.
 * @param {(id: string) => boolean} deps.personExists
 * @param {(id: string) => boolean} deps.personVaulted
 * @param {(handles: string[]) => string[]} deps.personIdsForHandles
 * @param {(file: {url: string, sourceHandle?: string | null}) => string[]} deps.handlesFor - the
 *   post's author and source account handles.
 * @param {(url: string) => boolean} deps.isVaulted
 * @param {() => boolean} deps.vaultHasPeople - whether indexing could move a file into the Vault.
 * @param {(id: string) => Promise<{id: string, title: string} | undefined>} [deps.findChat] - a chat
 *   the account can post to, by id.
 * @param {(entry: {event: string, code?: string, count?: number}) => void} [deps.log]
 * @param {() => number} [deps.now]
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
  vaultHasPeople,
  findChat = async () => undefined,
  log = () => {},
  now = () => Date.now(),
}) {
  const record = (id) => (typeof id === 'string' && id ? store.get(NAMESPACE, id) : undefined);
  const enabled = (id) => Boolean(record(id));
  const present = (id) => {
    const current = record(id);
    return {
      enabled: Boolean(current),
      vaulted: personVaulted(id),
      destination: current?.destination ?? null,
      destinationTitle: current?.destinationTitle ?? null,
    };
  };
  const safely = (fn) => {
    try {
      fn();
    } catch (error) {
      log({
        event: 'telegram.autoSendFailed',
        code: typeof error?.code === 'string' ? error.code : 'ERROR',
      });
    }
  };

  // Sends a post whose files are all indexed, unless the Vault now covers it.
  function release(entry) {
    store.remove(PENDING, entry.urls[0]);
    if (entry.personIds.some((id) => personVaulted(id))) {
      log({ event: 'telegram.autoSendSkippedVault', count: entry.urls.length });
      return;
    }
    const urls = entry.urls.filter((url) => !isVaulted(url));
    if (urls.length < entry.urls.length)
      log({ event: 'telegram.autoSendSkippedVault', count: entry.urls.length - urls.length });
    if (!urls.length) return;
    if (!connected()) {
      log({ event: 'telegram.autoSendNotConnected', count: urls.length });
      return;
    }
    const destination = entry.personIds.map((id) => record(id)?.destination).find(Boolean);
    uploads.enqueue(urls, undefined, destination ? { auto: true, destination } : { auto: true });
  }

  return {
    /** {enabled, vaulted, destination, destinationTitle} for the person page. */
    setting(id) {
      if (!personExists(id)) throw failure(404, 'NOT_FOUND');
      return present(id);
    },

    vaulted: (id) => typeof id === 'string' && personVaulted(id),

    set(id, value) {
      if (typeof value !== 'boolean') throw failure(400, 'AUTO_SEND_INVALID');
      if (!personExists(id)) throw failure(404, 'NOT_FOUND');
      if (value && personVaulted(id)) throw failure(409, 'PERSON_VAULTED');
      // Switching on an already opted-in person keeps the chat picked for them.
      if (value) store.set(NAMESPACE, record(id) || { enabledAt: now() }, id);
      else store.remove(NAMESPACE, id);
      return present(id);
    },

    /**
     * Picks the chat an opted-in person's posts go to (RC-118); null goes back
     * to the configured chat. Only a chat in the account's dialog list is taken.
     */
    async setDestination(id, destination) {
      if (!personExists(id)) throw failure(404, 'NOT_FOUND');
      if (personVaulted(id)) throw failure(409, 'PERSON_VAULTED');
      if (!enabled(id)) throw failure(409, 'AUTO_SEND_OFF');
      if (destination !== null && (typeof destination !== 'string' || !destination))
        throw failure(400, 'TELEGRAM_DESTINATION_INVALID');
      const chat = destination === null ? null : await findChat(destination);
      if (destination !== null && !chat) throw failure(400, 'TELEGRAM_DESTINATION_INVALID');
      // Switched off while the chat list was being read: nothing to keep it for.
      const current = record(id);
      if (!current) throw failure(409, 'AUTO_SEND_OFF');
      const next = { ...current, destination: chat?.id, destinationTitle: chat?.title };
      if (!chat) {
        delete next.destination;
        delete next.destinationTitle;
      }
      store.set(NAMESPACE, next, id);
      return present(id);
    },

    /**
     * Drops pending posts left over from a run that stopped before indexing
     * them, and sends the rest when the Vault has no people to capture them.
     * Call after the upload queue has started.
     */
    start() {
      safely(() => {
        const cutoff = now() - PENDING_TTL_MS;
        const entries = store.listAll(PENDING);
        const stale = entries.filter((entry) => !(entry.at >= cutoff));
        for (const entry of stale) store.remove(PENDING, entry.urls?.[0]);
        if (stale.length) log({ event: 'telegram.autoSendDroppedStale', count: stale.length });
        if (!vaultHasPeople()) for (const entry of entries) if (entry.at >= cutoff) release(entry);
      });
    },

    /**
     * The onDownloaded hook: `files` are one post's files. When the post's
     * handle belongs to an opted-in person, the post waits for indexing.
     * Never throws, so a failure here cannot affect the download.
     */
    onDownloaded(files) {
      safely(() => {
        if (!Array.isArray(files) || !files.length) return;
        const handles = [...new Set(files.flatMap((file) => handlesFor(file)))];
        const personIds = personIdsForHandles(handles);
        if (!personIds.some(enabled)) return;
        const urls = [...new Set(files.map((file) => file.url))];
        const entry = { urls, waiting: urls, personIds, at: now() };
        store.set(PENDING, entry, urls[0]);
        // Nobody in the Vault, so indexing cannot capture these files: no need to wait.
        if (!vaultHasPeople()) release(entry);
      });
    },

    /**
     * Called with the urls of an index batch that finished. A pending post is
     * released once none of its files are still waiting.
     */
    onIndexed(indexedUrls) {
      safely(() => {
        const indexed = new Set(indexedUrls || []);
        if (!indexed.size) return;
        for (const entry of store.listAll(PENDING)) {
          const waiting = entry.waiting.filter((url) => !indexed.has(url));
          if (waiting.length === entry.waiting.length) continue;
          if (waiting.length) store.set(PENDING, { ...entry, waiting }, entry.urls[0]);
          else release(entry);
        }
      });
    },
  };
}

module.exports = { createTelegramAutoSend, PENDING_TTL_MS };
