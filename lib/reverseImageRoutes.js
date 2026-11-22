'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const formidable = require('formidable');
const { fingerprintImage, prepareAuthorizedRecord } = require('./reverseImageIndex');
const { createReverseImageStore } = require('./reverseImageStore');
const { search } = require('./reverseImageSearch');

// clipEmbedQuery(filePath) -> {ok, embedding}: the query's CLIP vector,
// built the same way as the library's stored ones (clipIndex.embedQuery).
// Optional; without it, or when it fails, search uses hashes and faces only.
function registerReverseImageRoutes(
  router,
  { store = createReverseImageStore(), library = null, clipEmbedQuery = null } = {},
) {
  const revisions = new Map();

  function upload(handler) {
    return async (req, res) => {
      const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'rollcall-search-'));
      try {
        const form = formidable.formidable({
          uploadDir: dir,
          maxFiles: 1,
          maxFileSize: 20 * 1024 * 1024,
          maxFields: 10,
          maxFieldsSize: 16384,
        });
        const [fields, files] = await form.parse(req);
        const images = files.image || [];
        if (images.length !== 1) return res.status(400).json({ error: 'Supply one image' });
        const field = (name) =>
          Array.isArray(fields[name]) && fields[name].length === 1 ? fields[name][0] : undefined;
        await handler(req, res, images[0].filepath, field);
      } catch (err) {
        if (!res.headersSent) res.status(400).json({ error: err.message });
      } finally {
        await fs.promises.rm(dir, { recursive: true, force: true });
      }
    };
  }

  router.post(
    '/reverse-search/sources',
    upload(async (_req, res, file, field) => {
      if (field('authorized') !== 'true')
        return res.status(400).json({ error: 'Explicit authorization is required' });
      const sourceUrl = field('sourceUrl');
      let canonical;
      try {
        canonical = new URL(sourceUrl).href;
      } catch {
        return res.status(400).json({ error: 'A valid source URL is required' });
      }
      const revision = revisions.get(canonical) || 0;
      const record = await prepareAuthorizedRecord(
        file,
        {
          authorized: true,
          sourceUrl: canonical,
          context: { caption: field('caption') || '', postedAt: field('postedAt') || null },
        },
        { includeFaces: field('includeFaces') === 'true' },
      );
      // A CLIP vector lets crops and overlaid copies of this source match
      // (RC-47). Best effort: without one the source still matches by hash
      // and faces.
      const clip = clipEmbedQuery ? await clipEmbedQuery(file).catch(() => null) : null;
      if (clip?.ok) record.clip = Array.from(clip.embedding);
      if ((revisions.get(canonical) || 0) !== revision)
        return res.status(409).json({ error: 'Source authorization changed during indexing' });
      store.put(record);
      res.json({
        sourceUrl: record.sourceUrl,
        context: record.context,
        faceCount: record.faces.length,
      });
    }),
  );

  router.get('/reverse-search/sources', (_req, res) => {
    res.json({
      sources: store.list().map(({ sourceUrl, context, faces }) => ({
        sourceUrl,
        context,
        faceCount: (faces || []).length,
      })),
    });
  });

  router.post('/reverse-search/revoke', (req, res) => {
    if (typeof req.body?.sourceUrl !== 'string')
      return res.status(400).json({ error: 'sourceUrl is required' });
    let sourceUrl;
    try {
      sourceUrl = new URL(req.body.sourceUrl).href;
    } catch {
      return res.status(400).json({ error: 'A valid source URL is required' });
    }
    revisions.set(sourceUrl, (revisions.get(sourceUrl) || 0) + 1);
    store.remove(sourceUrl);
    res.json({ removed: true });
  });

  router.post(
    '/reverse-search',
    upload(async (_req, res, file, field) => {
      const includeFaces = field('includeFaces') === 'true';
      const query = await fingerprintImage(file, { includeFaces });
      const clip = clipEmbedQuery ? await clipEmbedQuery(file).catch(() => null) : null;
      if (clip?.ok) query.clip = clip.embedding;
      const indexedLibrary = library
        ? await library.list(_req, includeFaces)
        : { records: [], skipped: 0 };
      const records = [
        ...store.list(),
        ...(library ? library.filterVisible(_req, indexedLibrary.records) : []),
      ];
      res.json({
        matches: search(query, records),
        indexedCount: records.length,
        skippedCount: indexedLibrary.skipped,
        clipUsed: Boolean(query.clip),
      });
    }),
  );
}

module.exports = { registerReverseImageRoutes };
