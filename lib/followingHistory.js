'use strict';

const namespace = 'tiktok-following';
const key = (handle) => handle.replace(/^@/, '').toLowerCase();

function view(snapshot) {
  if (!snapshot) return null;
  const { accounts, ...details } = snapshot;
  const handles = new Set();
  const users = accounts.filter((row) => {
    const handle = key(row.uniqueId);
    if (row.unfollowedAt || handles.has(handle)) return false;
    handles.add(handle);
    return true;
  });
  return { ...details, users };
}

function createFollowingHistory(store) {
  const load = (owner) => store.get(namespace, key(owner));
  function record(owner, result, at) {
    return store.transaction(() => {
      const previous = load(owner);
      const { source, ownerUid, exportTime, total, hasMore } = result;
      // Requests may finish out of order. File mtime can disqualify a stale
      // export, but cannot prove when TikTok actually collected the list.
      if (
        previous &&
        (at <= previous.observedAt ||
          (source === 'Export' && exportTime <= (previous.exportTime ?? previous.observedAt)))
      ) {
        return view(previous);
      }
      // A recycled owner handle starts a separate baseline. The previous account's
      // history is kept under its account id, so one wrong id lookup can't erase it.
      const recycled = previous?.ownerUid && ownerUid && previous.ownerUid !== ownerUid;
      if (recycled) store.set(namespace, previous, `${key(owner)}:${previous.ownerUid}`);
      const prior = recycled ? null : previous;
      const accounts = prior?.accounts || [];
      const events = prior?.events || [];
      const byUid = new Map(),
        bySec = new Map(),
        byHandle = new Map();
      for (const row of accounts) {
        if (row.uid) byUid.set(row.uid, row);
        if (row.secUid) bySec.set(row.secUid, row);
        if (!row.unfollowedAt) byHandle.set(key(row.uniqueId), row);
      }
      const seen = new Set();
      const handles = new Set();
      const current = [];
      const event = (type, row, from) => {
        // Growing the first page reveals existing accounts, not new follows.
        if (!prior || (type === 'follow' && !prior.baselineComplete)) return;
        events.push({
          type,
          at,
          handle: row.uniqueId,
          ...(row.uid ? { uid: row.uid } : {}),
          ...(row.secUid ? { secUid: row.secUid } : {}),
          ...(from ? { from } : {}),
        });
      };
      for (const user of result.users) {
        if (typeof user.uniqueId !== 'string' || !user.uniqueId) continue;
        const handle = key(user.uniqueId);
        if (handles.has(handle)) continue;
        handles.add(handle);
        const uid = user.uid ? String(user.uid) : null;
        const secUid = user.secUid || null;
        const uidMatch = byUid.get(uid);
        const secMatch = bySec.get(secUid);
        const stable = uidMatch || secMatch;
        if (
          (uidMatch && secMatch && uidMatch !== secMatch) ||
          (stable?.uid && uid && stable.uid !== uid) ||
          (stable?.secUid && secUid && stable.secUid !== secUid)
        )
          continue;
        const sameHandle = byHandle.get(handle);
        // An export observes a handle only. Never infer a rename or resurrect
        // an old identity from a handle match after an absence.
        const handleOnly = (!uid && !secUid) || (!sameHandle?.uid && !sameHandle?.secUid);
        let row = stable || (handleOnly ? sameHandle : null);
        if (seen.has(row)) continue;
        if (!row) {
          row = { firstSeen: at, uniqueId: user.uniqueId, uid, secUid };
          event('follow', row);
        } else {
          if (key(row.uniqueId) !== handle) {
            const from = row.uniqueId;
            row.uniqueId = user.uniqueId;
            event('rename', row, from);
          }
          if (row.unfollowedAt) event('refollow', row);
        }
        Object.assign(row, { uniqueId: user.uniqueId, lastSeen: at, unfollowedAt: null });
        if (uid) row.uid = uid;
        if (secUid) row.secUid = secUid;
        if (user.nickname) row.nickname = user.nickname;
        if (user.avatar) row.avatar = user.avatar;
        if (uid) byUid.set(uid, row);
        if (secUid) bySec.set(secUid, row);
        current.push(row);
        seen.add(row);
      }
      // An empty answer, or one that disagrees with the owner's own following
      // count, could otherwise mark every saved account unfollowed.
      const complete =
        !result.incomplete &&
        !result.capped &&
        hasMore === false &&
        result.users.length > 0 &&
        (result.followingCount == null || result.followingCount === total) &&
        total === current.length &&
        current.length === result.users.length;
      const canRemove = complete && source === 'TikWM' && ownerUid && ownerUid === prior?.ownerUid;
      for (const row of accounts) {
        if (seen.has(row)) continue;
        if (!row.unfollowedAt && canRemove) {
          row.unfollowedAt = at;
          event('unfollow', row);
        }
        current.push(row);
      }
      const snapshot = {
        source,
        observedAt: at,
        complete,
        baselineComplete: complete || Boolean(prior?.baselineComplete),
        hasMore,
        total,
        events,
        accounts: current,
        ownerUid: ownerUid || prior?.ownerUid,
        exportTime,
        count: result.count,
      };
      store.set(namespace, snapshot, key(owner));
      return view(snapshot);
    });
  }
  return { read: (owner) => view(load(owner)), record };
}

module.exports = { createFollowingHistory };
