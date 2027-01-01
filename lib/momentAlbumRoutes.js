'use strict';

// Moment Albums API (RC-76), mounted by createFaceRoutes under /moment-albums.
// Entries are time ranges from library videos. While the Vault is locked, an
// entry from a vaulted video is treated as absent everywhere: it isn't
// counted, used as a cover or listed (its title is user text that could say
// what the video shows), and it can't be edited, removed or added. Hidden
// entries keep their place when the visible ones are reordered. An entry whose
// file is gone is hidden as well: it may be from the Vault, and nothing says so
// any more (RC-212).

const { validateRange } = require('./momentAlbumStore');
const vaultStore = require('./vaultStore');

const MAX_NAME_LENGTH = 120;
const MAX_TITLE_LENGTH = 200;

function cleanName(value) {
  const name = typeof value === 'string' ? value.trim() : '';
  return name && name.length <= MAX_NAME_LENGTH ? name : null;
}

// undefined: unchanged; null: cleared; false: invalid.
function cleanTitle(value) {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== 'string') return false;
  const title = value.trim();
  if (title.length > MAX_TITLE_LENGTH) return false;
  return title || null;
}

/**
 * @param {object} router
 * @param {object} deps
 * @param {ReturnType<import('./momentAlbumStore').createMomentAlbumStore>} deps.store
 * @param {() => {url: string, type: string}[]} deps.libraryFiles - the media dir's current files.
 * @param {(req: object) => boolean} deps.isVaultUnlocked
 */
function registerMomentAlbumRoutes(router, { store, libraryFiles, isVaultUnlocked }) {
  // The files there are, and which media the caller may know about. Read once
  // for each request.
  function viewOf(req) {
    const files = new Map(libraryFiles().map((file) => [file.url, file]));
    const unlocked = isVaultUnlocked(req);
    const canSee = (url) =>
      unlocked || (files.has(url) && !vaultStore.isVaulted(vaultStore.relFromUrl(url)));
    return { files, canSee };
  }

  const visibleEntries = ({ canSee }, album) => album.entries.filter((e) => canSee(e.mediaUrl));

  function describeAlbum(view, album, { withEntries }) {
    const entries = visibleEntries(view, album);
    const first = entries.find((entry) => view.files.has(entry.mediaUrl));
    const summary = {
      id: album.id,
      name: album.name,
      createdAt: album.createdAt,
      updatedAt: album.updatedAt,
      entryCount: entries.length,
      cover: first ? { mediaUrl: first.mediaUrl, start: first.start } : null,
    };
    if (!withEntries) return summary;
    return {
      ...summary,
      entries: entries.map((entry) => {
        const file = view.files.get(entry.mediaUrl);
        return { ...entry, type: file?.type || 'video', missing: !file };
      }),
    };
  }

  // Wraps a handler so store validation errors are 400s, not 500s.
  const handle = (fn) => (req, res) => {
    try {
      fn(req, res);
    } catch (err) {
      if (/must be|must list/.test(err.message))
        return res.status(400).json({ error: err.message });
      res.status(500).json({ error: err.message });
    }
  };

  router.get(
    '/moment-albums',
    handle((req, res) => {
      const view = viewOf(req);
      res.json({
        albums: store
          .listAlbums()
          .map((album) => describeAlbum(view, album, { withEntries: false })),
      });
    }),
  );

  router.post(
    '/moment-albums',
    handle((req, res) => {
      const name = cleanName(req.body?.name);
      if (!name)
        return res.status(400).json({ error: `name must be 1-${MAX_NAME_LENGTH} characters` });
      res
        .status(201)
        .json({
          album: describeAlbum(viewOf(req), store.createAlbum(name), { withEntries: true }),
        });
    }),
  );

  router.get(
    '/moment-albums/:id',
    handle((req, res) => {
      const album = store.getAlbum(req.params.id);
      if (!album) return res.status(404).json({ error: 'not found' });
      res.json({ album: describeAlbum(viewOf(req), album, { withEntries: true }) });
    }),
  );

  router.patch(
    '/moment-albums/:id',
    handle((req, res) => {
      const name = cleanName(req.body?.name);
      if (!name)
        return res.status(400).json({ error: `name must be 1-${MAX_NAME_LENGTH} characters` });
      const album = store.renameAlbum(req.params.id, name);
      if (!album) return res.status(404).json({ error: 'not found' });
      res.json({ album: describeAlbum(viewOf(req), album, { withEntries: true }) });
    }),
  );

  router.delete(
    '/moment-albums/:id',
    handle((req, res) => {
      const album = store.getAlbum(req.params.id);
      if (!album) return res.status(404).json({ error: 'not found' });
      // Deleting would also delete entries the caller can't see.
      if (visibleEntries(viewOf(req), album).length !== album.entries.length) {
        return res.status(403).json({ error: 'Unlock the Vault to delete this album' });
      }
      store.deleteAlbum(album.id);
      res.json({ ok: true });
    }),
  );

  router.post(
    '/moment-albums/:id/entries',
    handle((req, res) => {
      const { mediaUrl, start, end } = req.body || {};
      if (typeof mediaUrl !== 'string' || !mediaUrl) {
        return res.status(400).json({ error: 'mediaUrl required' });
      }
      const problem = validateRange(start, end);
      if (problem) return res.status(400).json({ error: problem });
      const title = cleanTitle(req.body.title);
      if (title === false) {
        return res
          .status(400)
          .json({ error: `title must be at most ${MAX_TITLE_LENGTH} characters` });
      }
      const { files, canSee } = viewOf(req);
      if (!canSee(mediaUrl)) return res.status(403).json({ error: 'Vault locked' });
      const file = files.get(mediaUrl);
      if (!file) return res.status(404).json({ error: 'Media not found' });
      if (file.type !== 'video') {
        return res.status(400).json({ error: 'Only videos can be added to a moment album' });
      }
      const entry = store.addEntry(req.params.id, { mediaUrl, start, end, title: title ?? null });
      if (!entry) return res.status(404).json({ error: 'not found' });
      res.status(201).json({ entry });
    }),
  );

  // A hidden entry answers like a missing one, so its existence isn't revealed.
  function visibleEntry(req, res) {
    const album = store.getAlbum(req.params.id);
    const entry = album?.entries.find((e) => e.id === req.params.entryId);
    if (!entry || !viewOf(req).canSee(entry.mediaUrl)) {
      res.status(404).json({ error: 'not found' });
      return null;
    }
    return entry;
  }

  router.patch(
    '/moment-albums/:id/entries/:entryId',
    handle((req, res) => {
      if (!visibleEntry(req, res)) return;
      const title = cleanTitle(req.body?.title);
      if (title === false) {
        return res
          .status(400)
          .json({ error: `title must be at most ${MAX_TITLE_LENGTH} characters` });
      }
      const { start, end } = req.body || {};
      const entry = store.updateEntry(req.params.id, req.params.entryId, { start, end, title });
      res.json({ entry });
    }),
  );

  router.delete(
    '/moment-albums/:id/entries/:entryId',
    handle((req, res) => {
      if (!visibleEntry(req, res)) return;
      store.removeEntry(req.params.id, req.params.entryId);
      res.json({ ok: true });
    }),
  );

  // `entryIds` orders the entries the caller can see; hidden entries keep
  // the positions they had.
  router.put(
    '/moment-albums/:id/order',
    handle((req, res) => {
      const album = store.getAlbum(req.params.id);
      if (!album) return res.status(404).json({ error: 'not found' });
      const ids = req.body?.entryIds;
      if (!Array.isArray(ids) || !ids.every((id) => typeof id === 'string')) {
        return res.status(400).json({ error: 'entryIds must be a list of entry ids' });
      }
      const view = viewOf(req);
      const visible = new Set(visibleEntries(view, album).map((e) => e.id));
      if (
        ids.length !== visible.size ||
        new Set(ids).size !== ids.length ||
        !ids.every((id) => visible.has(id))
      ) {
        return res.status(400).json({ error: 'order must list every entry once' });
      }
      const queue = [...ids];
      const full = album.entries.map((e) => (visible.has(e.id) ? queue.shift() : e.id));
      store.reorderEntries(album.id, full);
      res.json({ album: describeAlbum(view, store.getAlbum(album.id), { withEntries: true }) });
    }),
  );
}

module.exports = { registerMomentAlbumRoutes };
