# face-people-indexer

Face detection, embedding, and person-clustering, extracted from
[MessageForge](https://github.com/buluma/messageforge)'s media people-grouping
feature so it can be reused across host apps (MessageForge, a future
WhatsApp-alternative bot, `telegram-media-downloader`) without duplicating it
in each one.

This package does **not** run face detection itself. It talks HTTP to an
externally managed ArcFace sidecar using the `tgdl-faces` contract
(`GET /health`, `POST /detect`, `POST /cluster` — InsightFace `buffalo_l`,
512-dim embeddings). Bring your own sidecar; this library only consumes one.

## Install

```bash
npm install
cp .env.example .env   # if you add one; otherwise set env vars directly
```

## Usage

```js
const { faceIndexer, createFaceRoutes } = require('@buluma/face-people-indexer');

// Point at the sidecar and your media data dir.
process.env.FACE_SIDECAR_URL = 'http://127.0.0.1:8011';
process.env.FACE_DATA_DIR = '/path/to/your/data';

// Mount the routes on your Express app, e.g. under /api/media:
app.use('/api/media', createFaceRoutes({
    mediaDataDir: DATA_DIR,
    scanMediaDir,          // (dir, base, out[]) => void — your media file scanner
    mediaExts,             // set of extensions your scanner cares about
    facesDir: faceIndexer.FACES_DIR,
    facesBuildIndex: faceIndexer.buildIndex,
    facesStatus: faceIndexer.getStatus,
    getPersons: faceIndexer.getPersons,
    getFaceCoverage: faceIndexer.getFaceCoverage,
    renamePerson: faceIndexer.renamePerson,
    mergePerson: faceIndexer.mergePerson,
    deletePerson: faceIndexer.deletePerson,
    linkPersonJid: faceIndexer.linkPersonJid,
}));

// Kick off (or let your own media-watcher call) an index build:
await faceIndexer.buildIndex(allMediaFiles); // [{ url: '/media-files/...', type: 'image' | 'video' }]
```

## Config (env vars)

| Var | Default | Purpose |
| --- | --- | --- |
| `FACE_DATA_DIR` | `./data` (cwd) | Where `face-index.json` and `.faces/` crops live |
| `FACE_SIDECAR_URL` | `http://127.0.0.1:8011` | tgdl-faces sidecar base URL |
| `FACE_SIDECAR_TIMEOUT_MS` | `60000` | Per-request timeout to the sidecar |
| `FACE_CLUSTER_TIMEOUT_MS` | `300000` | Timeout for the `/cluster` call |
| `FACE_CLUSTER_EPSILON` | `1.05` | DBSCAN eps for person clustering |
| `FACE_CLUSTER_MIN_POINTS` | `2` | DBSCAN min points |
| `FACE_PRIMARY_PATH_MODE` | `false` | Send file paths instead of base64 to `/detect` (only if sidecar shares your filesystem) |
| `FACE_SCAN_VIDEO` | `false` | Whether to sample frames from videos |
| `FACE_VIDEO_MAX_FRAMES` | `3` | Max frames sampled per video |
| `FACE_VIDEO_MIN_SPACING_SEC` | `2` | Min spacing between sampled frames |

## What moved here from MessageForge

- `lib/faceIndexer.js` — detection orchestration, JSON index read/write, person clustering/matching, face crop generation.
- `lib/faceRoutes.js` — Express router: `/persons`, `/face-coverage`, `/index-status`, `/index-faces`, `/persons/:id` (rename/merge/link/delete), `/face/:file` (crop static serve).
- `lib/faceSidecarClient.js` — HTTP client for the `tgdl-faces` sidecar contract.

MessageForge itself is unchanged — it keeps its own in-tree copy of these
files for now. See `docs/FACE-SIDECAR-MIGRATION.md` in the MessageForge repo
for the sidecar contract this package implements against.

## Standalone server (TikTok bridge)

For clients that talk to this package directly over the network (e.g.
`clipboard-vault-android` over Tailscale, with no WhatsApp/MessageForge hop),
run it as its own HTTP server:

```bash
PORT=8012 INDEXER_AUTH_TOKEN=some-shared-secret npm start
```

This mounts only the TikTok routes (face-indexing routes need a host-supplied
media dir/scanner — see "Usage" above, still embedded per-host):

| Route | Method | Body/Params | Response |
| --- | --- | --- | --- |
| `/health` | GET | — | `{ ok: true }` |
| `/tiktok/resolve` | POST | `{ url, quality?: 'hd' }` | Resolved no-watermark video URL + candidates (no server-side download/storage) |
| `/tiktok/profile/:username` | GET | — | Public profile stats + recent videos |

If `INDEXER_AUTH_TOKEN` is set, both `/tiktok/*` routes require an
`X-Indexer-Token` header matching it. Tailscale's network ACLs are the
primary boundary; the token is a cheap extra layer.

`lib/tiktokClient.js` and `lib/tiktokProfileScraper.js` are ported from
MessageForge's `plugins/tiktok.js` / `lib/tiktokProfileScraper.js`, stripped
of the WhatsApp-send / Telegram-relay / local-download bits — this package
never writes video files to disk, it only resolves URLs.

## Testing

```bash
npm test
```
