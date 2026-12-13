'use strict';

const { randomUUID } = require('node:crypto');
const namespace = 'tiktok-profile-recovery';

// Store a provider code only. Browser and transport messages can contain URLs or credentials.
function failure(error, widespread) {
  const code = String(error || '').split(':')[0];
  return {
    error: /^[a-zA-Z0-9_]{1,64}$/.test(code) ? code : 'fetch_failed',
    reason: widespread
      ? 'widespread'
      : code === 'user_not_found'
        ? 'not_found'
        : code === 'secUid_not_found'
          ? 'missing_identity'
          : 'unknown',
  };
}

// vaultLocked(req) defaults to locked so a host that omits it never reveals Vault people.
function createProfileRecovery(store, vault, indexer, vaultLocked = () => true) {
  const previews = new Map();
  const read = (id) => store.get(namespace, id);
  const save = (row) => store.set(namespace, { ...row, revision: randomUUID() }, row.personId);
  const key = vault.handleKey;
  function identity(id) {
    const person = store.readFaceIndexEntity('persons', id);
    return JSON.stringify([
      person?.identityHandle,
      person?.sourceHandles,
      person?.mergedHandleAliases,
    ]);
  }

  // Only the favorites job sees this override. The index and downloaded media keep their
  // original source handles, including after rebuilding from historical files.
  function monitoring(people) {
    return people.map((person) => {
      const replacement = person.favorite && read(person.id)?.replacement;
      return replacement ? { ...person, sourceHandles: [replacement] } : person;
    });
  }

  // Only a missing-account error queues a row. Auto-unfavoriting happens only on those
  // errors too. Rate limits and transport errors keep their evidence on the row without
  // queueing it, or reopening a dismissed one.
  function record(person, result, lastCheck, widespread, track, missingAccount) {
    store.transaction(() => {
      const prior = read(person.id);
      const handle = person.sourceHandles[0];
      const misses = track();
      const row = {
        ...prior,
        personId: person.id,
        handle,
        lastCheck,
        misses,
        available: result.ok,
        needsReview: !result.ok && (missingAccount || Boolean(prior?.needsReview)),
      };
      if (!result.ok)
        Object.assign(row, failure(result.error, widespread), {
          failedAt: lastCheck,
          failedHandle: handle,
        });
      else if (!result.failed?.length) row.lastSync = lastCheck;
      if (result.ok && result.secUid) row.secUid = result.secUid;
      save(row);
    });
  }

  function review() {
    const hidden = new Set(vault.listPeople().map((p) => p.id));
    const files = new Set(vault.list().map((file) => file.storageName));
    const people = new Map(indexer.getPersons().map((p) => [p.id, p]));
    const profiles = [];
    for (const row of store.listAll(namespace)) {
      const person = people.get(row.personId);
      if (!person || hidden.has(person.id) || !row.needsReview) continue;
      const mediaCount = new Set(
        person.mediaUrls.filter((url) => !files.has(vault.relFromUrl(url))),
      ).size;
      if (!mediaCount && person.mediaUrls.length) continue;
      if (key(row.replacement || person.sourceHandles[0]) !== key(row.handle)) continue;
      profiles.push({ ...row, name: person.name, favorite: person.favorite, mediaCount });
    }
    return profiles.sort((a, b) => b.lastCheck.localeCompare(a.lastCheck));
  }

  function conflict(id, handle) {
    return store
      .readFaceIndex(['persons'])
      .persons.filter(
        (p) =>
          p.id !== id &&
          [p.identityHandle, ...(p.sourceHandles || []), ...(p.mergedHandleAliases || [])].some(
            (alias) => key(alias) === key(handle),
          ),
      );
  }

  // Matches the Library's locked view: Vault people and people built only from Vault files.
  function hiddenFrom(req, people) {
    if (!vaultLocked(req)) return [];
    const vaulted = new Set(vault.listPeople().map((p) => p.id));
    const onlyVault = vault.onlyVaultMedia();
    return people.filter((p) => vaulted.has(p.id) || onlyVault(p.mediaUrls));
  }

  // hooks.blocked: the profile scheduler's rate-limit block. hooks.relinked: moves the
  // scheduler's monitor from the old handle to the relinked one.
  function mount(router, scraper, missing, busy, hooks = {}) {
    router.get('/profile-recovery', (_req, res) => res.json({ profiles: review() }));
    router.post('/profile-recovery', async (req, res) => {
      const { personId: id, action, handle, confirm, token } = req.body || {};
      const fail = (status, error) => res.status(status).json({ error });
      const find = () => review().find((p) => p.personId === id);
      const row = find();
      if (!row) return fail(404, 'Profile unavailable for review');
      if (busy()) return fail(409, 'Wait for the download to finish');
      if (action === 'restore') {
        if (!row.available || row.favorite)
          return fail(409, 'Recheck the profile before restoring');
        store.transaction(() => {
          missing.clear(id);
          indexer.toggleFavoritePerson(id);
          save({ ...read(id), needsReview: false });
        });
        return res.json({ ok: true });
      }
      if (action === 'dismiss') {
        // Keeps the evidence. Only a later missing-account failure queues the row again.
        save({ ...read(id), needsReview: false });
        return res.json({ ok: true });
      }
      const source = identity(id);
      const relink = action === 'relink';
      const preview = previews.get(id);
      if (relink && confirm !== true) return fail(400, 'Confirmation required');
      if (
        relink &&
        (!preview ||
          preview.token !== token ||
          preview.revision !== row.revision ||
          preview.source !== source ||
          preview.favorite !== row.favorite ||
          preview.expires < Date.now())
      )
        return fail(409, 'Preview the replacement again');
      if (!['preview', 'recheck', 'relink'].includes(action)) return fail(400, 'Invalid action');
      const recheck = action === 'recheck';
      const target = recheck ? row.handle : relink ? preview.handle : handle;
      if (
        typeof target !== 'string' ||
        !/^@?[\w.]{1,24}$/.test(target) ||
        target.endsWith('.') ||
        (!recheck && key(target) === key(row.handle))
      )
        return fail(400, 'Enter a different valid TikTok handle');
      const owners = () => (recheck ? [] : conflict(id, target));
      // A handle owned only by people this session cannot see fails like an unverifiable
      // profile, after the same lookup, so a locked session cannot probe Vault handles.
      const taken = (people) => people.length > hiddenFrom(req, people).length;
      if (taken(owners())) return fail(409, 'Handle already belongs to another person');
      if (hooks.blocked?.()) return fail(429, 'TikTok is rate limiting downloads. Try again later');
      if (relink) previews.delete(id);
      const result = await scraper.getProfile(target);
      // A sync, merge, Vault move or another review can happen during the remote lookup.
      const current = find();
      if (!current) return fail(404, 'Profile unavailable for review');
      const clashes = owners();
      if (
        busy() ||
        identity(id) !== source ||
        current.revision !== row.revision ||
        current.favorite !== row.favorite ||
        taken(clashes)
      )
        return fail(409, 'Profile changed or handle taken. Refresh and try again');
      const available = Boolean(
        !clashes.length && result.ok && result.secUid && key(result.uniqueId) === key(target),
      );
      const lastCheck = new Date().toISOString();
      const prior = read(id);
      if (recheck) {
        store.transaction(() => {
          if (available) missing.clear(id);
          save({
            ...prior,
            lastCheck,
            available,
            needsReview: !available || !row.favorite,
            ...(available
              ? { misses: 0, secUid: result.secUid }
              : { ...failure(result.error, false), failedAt: lastCheck, failedHandle: row.handle }),
          });
        });
        return res.json({ ok: true, available });
      }
      if (!available) return fail(409, 'Could not verify the replacement profile');
      // TikTok handles are case-insensitive and its canonical form is lowercase, but the
      // scraper's meta-tag fallback echoes the typed handle. Rebuilds match handles exactly.
      const canonical = '@' + key(result.uniqueId);
      if (!relink) {
        const token = randomUUID();
        previews.set(id, {
          token,
          revision: row.revision,
          source,
          favorite: row.favorite,
          handle: canonical,
          secUid: result.secUid,
          expires: Date.now() + 300000,
        });
        return res.json({
          handle: canonical,
          token,
          nickname: result.nickname,
          verified: result.verified,
          followerCount: result.followerCount,
          // A warning only: a reused handle claimed by someone else, rather than a rename.
          differentAccount: Boolean(prior?.secUid) && prior.secUid !== result.secUid,
        });
      }
      if (
        result.secUid !== preview.secUid ||
        canonical !== preview.handle ||
        preview.expires < Date.now()
      )
        return fail(409, 'Replacement changed. Preview again');
      store.transaction(() => {
        store.updateFaceIndexEntity('persons', id, (p) => {
          // Rebuilds use aliases to keep the original faces attached. Never rewrite their
          // source handles, historical media authors or import events.
          const aliases = new Set([...(p.mergedHandleAliases || []), p.identityHandle, row.handle]);
          p.mergedHandleAliases = [...aliases].filter((alias) => alias && alias !== canonical);
          p.identityHandle = canonical;
        });
        missing.clear(id);
        save({
          ...prior,
          handle: canonical,
          replacement: canonical,
          needsReview: !row.favorite,
          lastCheck,
          available: true,
          misses: 0,
          secUid: result.secUid,
        });
      });
      try {
        hooks.relinked?.(row.handle, canonical);
      } catch (error) {
        // The relink itself is saved. A scheduler storage failure only leaves the monitor behind.
        console.error('Profile recovery could not move the monitor: ' + error.message);
      }
      return res.json({ ok: true });
    });
  }
  return { mount, monitoring, record };
}
module.exports = { createProfileRecovery };
