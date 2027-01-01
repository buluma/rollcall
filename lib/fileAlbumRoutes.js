'use strict';

// Albums of picked files (RC-196), mounted by createFaceRoutes as /file-albums.
// Their files are listed by /media-list?album=<id>.
//
// While the Vault is locked, its files are treated as if they were gone: they
// are not counted, used as a cover, added or taken out, and the answer is the
// same as for a file that does not exist. So no answer may differ between an
// album with Vault files and one without.

const vaultStore = require('./vaultStore');

const MAX_NAME_LENGTH = 120;
// Fits the 1 MiB limit for JSON with the longest names a disk can hold.
const MAX_FILES = 500;

function cleanName(value) {
  const name = typeof value === 'string' ? value.trim() : '';
  return name && name.length <= MAX_NAME_LENGTH ? name : null;
}

/**
 * @param {object} router
 * @param {object} deps
 * @param {ReturnType<typeof import('./fileAlbumStore').createFileAlbumStore>} deps.store
 * @param {(req: object) => {url: string}[]} deps.visibleFiles - the files the caller may see, newest first.
 * @param {(req: object) => boolean} deps.isVaultUnlocked
 */
function registerFileAlbumRoutes(router, { store, visibleFiles, isVaultUnlocked }) {
  function describe(req, albums) {
    const files = visibleFiles(req).map(({ url }) => ({ url, rel: vaultStore.relFromUrl(url) }));
    return albums.map(({ id, name }) => {
      const rels = store.files(id);
      const shown = files.filter(({ rel }) => rels.has(rel));
      return { id, name, count: shown.length, cover: shown[0]?.url ?? null };
    });
  }

  const answer = (req, res, album) =>
    album
      ? res.json({ album: describe(req, [album])[0] })
      : res.status(404).json({ error: 'not found' });

  // Calls `handle` with the valid name from the request.
  const withName = (handle) => (req, res) => {
    const name = cleanName(req.body?.name);
    if (!name)
      return res.status(400).json({ error: `name must be 1-${MAX_NAME_LENGTH} characters` });
    handle(req, res, name);
  };

  // Calls `handle` with the paths of the files named in the request that the
  // caller may see, and how many others there were.
  const withFiles = (handle) => (req, res) => {
    const urls = req.body?.urls;
    if (
      !Array.isArray(urls) ||
      !urls.length ||
      urls.length > MAX_FILES ||
      urls.some((url) => typeof url !== 'string')
    )
      return res.status(400).json({ error: `Supply 1-${MAX_FILES} media URLs` });
    const visible = new Set(visibleFiles(req).map(({ url }) => vaultStore.relFromUrl(url)));
    // By path, as one file can be written as several URLs.
    const named = new Set(urls.map((url) => vaultStore.relFromUrl(url) ?? url));
    const rels = [...named].filter((rel) => visible.has(rel));
    const result = handle(req.params.id, rels, named.size - rels.length);
    if (!result) return res.status(404).json({ error: 'not found' });
    res.json(result);
  };

  router.get('/file-albums', (req, res) => {
    res.json({ albums: describe(req, store.list()) });
  });

  router.post(
    '/file-albums',
    withName((req, res, name) => {
      res.status(201);
      answer(req, res, store.create(name));
    }),
  );

  router.get('/file-albums/:id', (req, res) => answer(req, res, store.get(req.params.id)));

  router.patch(
    '/file-albums/:id',
    withName((req, res, name) => answer(req, res, store.rename(req.params.id, name))),
  );

  router.delete('/file-albums/:id', (req, res) => {
    // For every album: refusing only those with Vault files would tell which
    // have any, and deleting those would drop files nobody was told about.
    if (!isVaultUnlocked(req))
      return res.status(403).json({ error: 'Unlock the Vault to delete an album' });
    if (!store.remove(req.params.id)) return res.status(404).json({ error: 'not found' });
    res.json({ ok: true });
  });

  router.post(
    '/file-albums/:id/files',
    withFiles((id, rels, missing) => {
      const added = store.addFiles(id, rels);
      return added === null ? null : { added, already: rels.length - added, missing };
    }),
  );

  router.delete(
    '/file-albums/:id/files',
    withFiles((id, rels) => {
      const removed = store.removeFiles(id, rels);
      return removed === null ? null : { removed };
    }),
  );
}

module.exports = { registerFileAlbumRoutes };
