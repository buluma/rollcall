# Rollcall

Face detection, embedding, and person-clustering — every file that comes in
gets checked against who's already known, clustering recurring faces into a
roster of people instead of a pile of loose media. Extracted from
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
bun install
bunx playwright install chromium   # profile scraping and the browser smoke suite need Chromium
cp .env.example .env   # every var is optional; the file documents the defaults
```

Bun is the package manager, standalone server runtime, and test runner for this
repository (`bun@1.4.2`). The full suite runs through `bun run test` with
per-file isolation and coverage thresholds. `bun install` also
installs the Lefthook pre-commit hook, which formats staged files with Prettier
and runs the existing ESLint check on staged JavaScript files.

## Quick start (standalone server)

The standalone server needs a writable media directory and a reachable
`tgdl-faces` sidecar. This creates a local data layout, starts Rollcall on
loopback, and serves the People UI at <http://127.0.0.1:8012>:

```bash
mkdir -p data/media
ROLLCALL_DATA_DIR="$PWD/data" \
ROLLCALL_MEDIA_DIR="$PWD/data/media" \
bun run start
```

Set `HOST` to a non-loopback address only together with `INDEXER_AUTH_TOKEN` or
browser password auth; the server rejects an exposed, unauthenticated bind.
See [Config](#config-env-vars) for the sidecar and storage settings.

## Usage

```js
const { faceIndexer, mediaMeta, createFaceRoutes } = require('@buluma/rollcall');

// Point at the sidecar and your media data dir.
process.env.ROLLCALL_SIDECAR_URL = 'http://127.0.0.1:8011';
process.env.ROLLCALL_DATA_DIR = '/path/to/your/data';

// Mount the routes on your Express app, e.g. under /api/media:
app.use(
  '/api/media',
  createFaceRoutes({
    mediaDataDir: DATA_DIR,
    scanMediaDir, // (dir, base, out[]) => void — your media file scanner
    mediaExts, // Map of extension -> 'image' | 'video'
    facesDir: faceIndexer.FACES_DIR,
    mediaThumbsDir: mediaMeta.THUMBS_DIR, // optional — serves TikTok cover/avatar thumbs
    facesBuildIndex: faceIndexer.buildIndex,
    facesStatus: faceIndexer.getStatus,
    getPersons: faceIndexer.getPersons,
    getFaceCoverage: faceIndexer.getFaceCoverage,
    renamePerson: faceIndexer.renamePerson,
    mergePerson: faceIndexer.mergePerson,
    deletePerson: faceIndexer.deletePerson,
    deleteMediaFile: faceIndexer.deleteMediaFile,
    linkPersonJid: faceIndexer.linkPersonJid,
  }),
);

// Kick off (or let your own media-watcher call) an index build:
await faceIndexer.buildIndex(allMediaFiles); // [{ url: '/media-files/...', type: 'image' | 'video' }]
```

Every option above except `mediaThumbsDir` is required — `createFaceRoutes()`
throws on a missing one rather than mounting a router that 500s later.

`buildIndex()` resolves with an outcome rather than throwing, so a caller
driving its own retry loop doesn't have to infer one from `getStatus()`:

| Result                                      | Meaning                                                                                                                                                                                                                                        |
| ------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `{ ok: false, busy: true }`                 | A scan was already running; nothing was done. Wait and re-submit.                                                                                                                                                                              |
| `{ ok: false, error, retryable: true }`     | The run failed outright (sidecar down, cluster call failed). Worth retrying.                                                                                                                                                                   |
| `{ ok: true, indexed, skipped, retryable }` | The run completed. `skipped` lists per-file failures; `retryable` is true only if one of them was transient. A permanently rejected file (a corrupt image) is a **successful** run — it's recorded as processed and retrying achieves nothing. |

## Config (env vars)

| Var                              | Default                           | Purpose                                                                                                                                                                                                                    |
| -------------------------------- | --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ROLLCALL_DATA_DIR`              | `./data` (cwd)                    | Where `rollcall.sqlite`, `.rollcall/` crops and `.media-thumbs/` live. Existing JSON stores are imported once and retained as `.migrated` backups                                                                          |
| `ROLLCALL_MEDIA_DIR`             | falls back to `ROLLCALL_DATA_DIR` | Where `/media-files/<rel>` URLs resolve on disk. Setting it is also what enables the standalone server's face API, UI and `/tiktok/download`                                                                               |
| `ROLLCALL_SIDECAR_URL`           | `http://127.0.0.1:8011`           | tgdl-faces sidecar base URL                                                                                                                                                                                                |
| `ROLLCALL_SIDECAR_TIMEOUT_MS`    | `60000`                           | Per-request timeout to the sidecar                                                                                                                                                                                         |
| `ROLLCALL_CLUSTER_TIMEOUT_MS`    | `300000`                          | Timeout for the `/cluster` call                                                                                                                                                                                            |
| `ROLLCALL_CLUSTER_EPSILON`       | `0.98`                            | DBSCAN eps for person clustering                                                                                                                                                                                           |
| `ROLLCALL_CLUSTER_MIN_POINTS`    | `2`                               | DBSCAN min points                                                                                                                                                                                                          |
| `ROLLCALL_PRIMARY_PATH_MODE`     | `false`                           | Send file paths instead of base64 to `/detect` (only if sidecar shares your filesystem)                                                                                                                                    |
| `ROLLCALL_SCAN_VIDEO`            | `true`                            | Whether to sample frames from videos                                                                                                                                                                                       |
| `ROLLCALL_VIDEO_MAX_FRAMES`      | `3`                               | Max frames sampled per video                                                                                                                                                                                               |
| `ROLLCALL_VIDEO_MIN_SPACING_SEC` | `2`                               | Min spacing between sampled frames                                                                                                                                                                                         |
| `TIKWM_API_KEY`                  | unset                             | Paid [tikwmapi.com](https://tikwmapi.com) key, metered on a free tier — powers profile-download listings and the Following feed. Unset means those listings cannot be fetched (TikTok's own internal API for them is dead) |
| `TIKWM_API_BASE_URL`             | `https://api.tikwmapi.com`        | Override for testing                                                                                                                                                                                                       |
| `TIKWM_FOLLOWING_USERNAME`       | `shadowwalker652`                 | TikTok handle shown by `GET /tiktok/following` when no `username` query parameter is supplied; it also requires `TIKWM_API_KEY`                                                                                            |
| `LOG_FORMAT`                     | `text`                            | `json` makes every log line a single JSON object                                                                                                                                                                           |

Standalone-server-only (`bun run start`, see below — ignored when a host app embeds the library):

| Var                           | Default     | Purpose                                                                          |
| ----------------------------- | ----------- | -------------------------------------------------------------------------------- |
| `HOST`                        | `127.0.0.1` | Bind address. A non-loopback value requires token or browser password auth       |
| `PORT`                        | `8012`      | Listen port                                                                      |
| `INDEXER_AUTH_TOKEN`          | unset       | Shared secret required on `/tiktok/*` and `/api/media/*` via `X-Indexer-Token`   |
| `ROLLCALL_AUTH_PASSWORD_HASH` | unset       | scrypt hash for browser sign-in; generate with `bun scripts/create-auth-hash.js` |
| `ROLLCALL_VAULT_PASSWORD_HASH` | unset      | Second, independent scrypt hash that locks the Vault tab only; requires `ROLLCALL_SESSION_SECRET` too. Same generator as above |
| `ROLLCALL_SESSION_SECRET`     | unset       | Secret used to sign browser sessions; use a long random value                    |
| `ROLLCALL_COOKIE_SECURE`      | `false`     | Set `true` when HTTPS terminates in front of Rollcall                            |

## What moved here from MessageForge

- `lib/faceIndexer.js` — detection orchestration, JSON index read/write, person clustering/matching, face crop generation.
- `lib/faceRoutes.js` — Express router: `/persons`, `/face-coverage`, `/index-status`, `/index-faces`, `/persons/:id` (rename/merge/link/delete), `/face/:file` (crop static serve).
- `lib/faceSidecarClient.js` — HTTP client for the `tgdl-faces` sidecar contract.

MessageForge itself is unchanged — it keeps its own in-tree copy of these
files for now. See `docs/FACE-SIDECAR-MIGRATION.md` in the MessageForge repo
for the sidecar contract this package implements against.

## Standalone server (TikTok bridge + persons UI)

For clients that talk to this package directly over the network (e.g.
`clipboard-vault-android` over Tailscale, with no WhatsApp/MessageForge hop),
run it as its own HTTP server:

```bash
HOST=100.x.y.z PORT=8012 INDEXER_AUTH_TOKEN=some-shared-secret bun run start
```

By default it binds to `127.0.0.1` only (a bare `bun run start` never accidentally
exposes an unauthenticated API). Set `HOST` to your Tailscale address (or
`0.0.0.0`) to actually serve remote clients — the process refuses to start
on a non-loopback `HOST` unless token or browser password auth is also set.

For browser-only access, generate a password hash and configure it alongside a
separate session-signing secret:

```bash
bun scripts/create-auth-hash.js
export ROLLCALL_AUTH_PASSWORD_HASH='the-generated-hash'
export ROLLCALL_SESSION_SECRET="$(openssl rand -base64 48)"
export ROLLCALL_COOKIE_SECURE=true # when HTTPS terminates at Caddy or another proxy
```

The UI signs in with an HttpOnly, SameSite session cookie. Automation clients
can continue using `X-Indexer-Token`; browser state-changing requests include a
CSRF token automatically.

This always mounts the TikTok routes:

| Route                                | Method | Body/Params                                                | Response                                                                                                                                                                                                                                                                                                                            |
| ------------------------------------ | ------ | ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/health`                            | GET    | —                                                          | `{ ok, checks: { server, mediaDir?, sidecar?, sidecarError? } }` — 503 if `ROLLCALL_MEDIA_DIR` is set but unreadable, or the sidecar is unreachable                                                                                                                                                                                 |
| `/tiktok/resolve`                    | POST   | `{ url, quality?: 'hd' }`                                  | Resolved no-watermark video URL + candidates (no server-side download/storage)                                                                                                                                                                                                                                                      |
| `/tiktok/download`                   | POST   | `{ url, quality?: 'hd' }`                                  | Downloads the resolved video/photos into `ROLLCALL_MEDIA_DIR` and kicks off face-indexing on them. 503s if `ROLLCALL_MEDIA_DIR` isn't set                                                                                                                                                                                           |
| `/tiktok/refresh-meta`               | POST   | `{ limit?: 1-50, default 15 }`                             | Re-resolves already-downloaded files' `sourceUrl` and merges fresh stats, author and description into SQLite — oldest-refreshed first, one request every 1.5s. Meant for a periodic cron hit, not the UI                                                                                                                            |
| `/tiktok/download-profile`           | POST   | `{ username, limit?: 1-300, default 100, quality?: 'hd' }` | Downloads a TikTok profile's recent posts (skips anything already in the library by video id). Needs `TIKWM_API_KEY` for the video listing                                                                                                                                                                                          |
| `/tiktok/download-favorites`         | POST   | `{ limit?: 1-300, default 20, quality?: 'hd' }`            | Same as `/tiktok/download-profile`, run for every favorited person (People grid's ★) with a known handle — an incremental "anything new since last time" check, not a full backfill, so its default `limit` is much smaller. Meant for a periodic cron hit, not the UI. Shares its in-progress lock with `/tiktok/download-profile` |
| `/tiktok/download-profile/status`    | GET    | —                                                          | Current profile/favorites download progress, or `{ running: false }` when idle                                                                                                                                                                                                                                                      |
| `/tiktok/download-history`           | GET    | —                                                          | The newest-first, in-memory history of the most recent 20 profile/favorites download runs                                                                                                                                                                                                                                           |
| `/tiktok/profile/:username`          | GET    | —                                                          | Public profile stats + recent videos                                                                                                                                                                                                                                                                                                |
| `/tiktok/profile-summary/:username`  | GET    | —                                                          | Public profile summary without the post list                                                                                                                                                                                                                                                                                        |
| `/tiktok/following`                  | GET    | `?username=<handle>` optional                              | Profiles followed by `TIKWM_FOLLOWING_USERNAME`, or the supplied handle; requires `TIKWM_API_KEY`                                                                                                                                                                                                                                   |
| `/api/media/upload`                  | POST   | multipart `files` (up to 50 files, 1 GiB each)             | Validates supported images/videos, hashes them with SHA-256, stores vault metadata, deduplicates active items, and queues face indexing                                                                                                                                                                                             |
| `/api/media/vault/adopt`             | POST   | `{ urls: [...] }` (up to 200)                              | Registers existing media in place, hashes it, skips active hash duplicates, and preserves the source files                                                                                                                                                                                                                          |
| `/api/media/vault/items`             | GET    | `?deleted=true\|false`                                     | Lists durable vault records and their upload/index lifecycle state                                                                                                                                                                                                                                                                  |
| `/api/media/vault/items/:id/restore` | POST   | —                                                          | Restores a soft-deleted vault item and queues it for indexing                                                                                                                                                                                                                                                                       |

If `INDEXER_AUTH_TOKEN` is set, `/tiktok/*` and `/api/media/*` require an
`X-Indexer-Token` header matching it.

Deleting a media file (`DELETE /api/media/media` or `/media/batch`) moves
uploaded vault items into the data directory's `.vault-trash/` recovery area
and records them in SQLite; legacy files retain their existing permanent
delete behavior. It also permanently excludes a deleted item's TikTok video/photo id in SQLite — without
this, `/download-profile`/`/download-favorites` only dedup against what's
_currently_ stored in SQLite, so a deleted file's post would just
look new again on the next run and get re-downloaded.

The Library shows only unvaulted media, while the dedicated Vault section shows only vaulted media.
The underlying filters use `GET /api/media/media-list?vault=vaulted` or `vault=unvaulted`; each
response also includes `vaultCounts` for the current search/tag/coverage scope. Files without a
`vaultId` are legacy or externally downloaded media that has not been registered in the vault.

`lib/tiktokClient.js` and `lib/tiktokProfileScraper.js` are ported from
MessageForge's `plugins/tiktok.js` / `lib/tiktokProfileScraper.js`, stripped
of the WhatsApp-send / Telegram-relay / local-download bits — those two
modules (and the `/tiktok/resolve` / `/tiktok/profile` routes built on them)
never write to disk, they only resolve URLs. `lib/tiktokDownload.js` and
`/tiktok/download` are the one exception: they deliberately do download and
save into `ROLLCALL_MEDIA_DIR`, see "Face-indexing UI" below.

### Face-indexing UI

Set `ROLLCALL_MEDIA_DIR` to a directory of photos/videos to also mount the face
routes (under `/api/media`, matching `faceIndexer.js`'s baked-in crop-URL
prefix) plus a small built-in persons management page at `/`:

```bash
ROLLCALL_MEDIA_DIR=/path/to/media ROLLCALL_DATA_DIR=/path/to/data bun run start
```

The page (`public/`, plain HTML/CSS/JS, no build step) lets you trigger a
scan, browse detected persons as a grid of face crops, rename/merge/delete
them, and search by name. It's served unauthenticated (it's static
HTML/JS with no data in it); its `fetch()` calls to `/api/media/*` and
`/media-files/*` carry `INDEXER_AUTH_TOKEN` when set, prompting for it once
and caching it in `localStorage`.

It also has a "paste a TikTok link" bar wired to `/tiktok/download`: submitting
it downloads the resolved video (or photo-post images) into `ROLLCALL_MEDIA_DIR`
and automatically kicks off indexing on the new file(s), same as clicking
"Scan & index media".

The Add media dialog also supports direct browser uploads. Uploads are checked
against their file contents (Sharp for images and container signatures for
videos), assigned opaque collision-safe storage names, hashed for
deduplication, and indexed asynchronously. Uploading remains successful when
the face sidecar is unavailable; the vault record reports `queued`, `indexing`,
`indexed`, or `failed` separately from the upload itself.

`lib/mediaScanner.js` is a minimal image/video directory walker for this
standalone mode — host apps that embed `createFaceRoutes()` directly
typically already have their own scanner (e.g. MessageForge's
`lib/mediaRoutes.js`) and should keep using that instead.

### Maintenance scripts

`scripts/resplit-persons.js` — one-time migration for persons indexed before
a TikTok handle became the primary identity key (`lib/faceIndexer.js`'s
`rebuildPersons()` handle boundary): re-derives every person from the
already-indexed faces alone (no new detection), splitting any person whose
faces span more than one handle. Also backfills `sourceHandle` on any face
record detected before that fix shipped — those permanently carry no
handle at all, even though their media metadata entry has always
had the correct one, which without this backfill lets them keep re-matching
their old (jumbled) person by plain embedding similarity instead of
consolidating into the correct handle-keyed person. A normal scan won't do
either of these on its own —
`buildIndex()` only reruns person-building when something new was actually
detected, so an already-fully-scanned library with an old jumbled person
stays jumbled without it. Needs the same `ROLLCALL_DATA_DIR`/
`ROLLCALL_MEDIA_DIR`/`ROLLCALL_SIDECAR_URL` as the server itself:

```bash
bun scripts/resplit-persons.js            # dry run: reports what would change
bun scripts/resplit-persons.js --apply    # writes the split
```

A dry run leaves the SQLite face index untouched, but the reclustering it
runs to produce the report still calls the same crop-selection logic a real
scan does — cover-crop images under `.rollcall/` can get rewritten either
way, independent of `--apply`. Refuses to run against a stale/version-
mismatched index (would otherwise `--apply` an empty result over the real
one) — run a normal scan first if it reports that.

## Logging

Set `LOG_FORMAT=json` to make every log line (both this process's own
request/queue logs and `faceIndexer.js`'s internal ones) a single JSON
object, easier to grep/ship from a log file or container stdout than the
default human-readable text. `GET /health` reports whether the sidecar and
`ROLLCALL_MEDIA_DIR` are actually reachable (503 if not), not just that the
process is up.

For data ownership, backup/restore, and common degraded-health recovery,
see [operations](docs/OPERATIONS.md).

## Testing

```bash
bun run test
bun run lint
bun run format:check
```

Run the test suite serially when sharing a constrained machine or diagnosing a
timeout:

```bash
bun run test

# Start the standalone server with a fixture and verify the live UI in Chromium.
bun run e2e:smoke
```
