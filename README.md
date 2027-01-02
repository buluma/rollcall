# Rollcall

Face detection, embedding, and person-clustering — every file that comes in gets checked against who's already known, clustering recurring faces into a roster of people instead of a pile of loose media. Host apps can embed it as a library, or run it as its own standalone server.

This package does **not** run face detection itself. It talks HTTP to an externally managed ArcFace sidecar using the `tgdl-faces` contract (`GET /health`, `POST /detect`, `POST /cluster-packed` or, on an older sidecar, `POST /cluster` — InsightFace `buffalo_l`, 512-dim embeddings). Bring your own sidecar; this library only consumes one.

## Documentation

- [User guide](docs/USER_GUIDE.md): Inbox, quality review, duplicates, and import history.
- [Operations](docs/OPERATIONS.md): deployment checks, backups, migrations, and recovery.
- [Contributing](docs/CONTRIBUTING.md): development commands, runtime boundaries, and frontend changes.

## How people are identified

Media with a known TikTok author handle belongs to that handle's person. Face clustering identifies people only for media without a known handle; within a handle it helps choose a representative face crop. Combining two handles into one person requires a manual merge.

## Install

Install Bun 1.4.5 canary and put `ffmpeg` and `ffprobe` on `PATH` for video frame sampling and thumbnails. The Docker image includes these video tools and Chromium. A reachable ArcFace sidecar is a separate prerequisite in either mode.

```bash
bun install
bunx playwright install chromium   # profile scraping and the browser smoke suite need Chromium
cp .env.example .env   # review paths, sidecar URL, and authentication before starting
```

Bun is the package manager, standalone server runtime, and test runner for this repository (`bun@1.4.5-canary.1`). The full suite runs through `bun run test` with per-file isolation and coverage thresholds. `bun install` also installs the Lefthook pre-commit hook, which formats and lints staged files with Bun.

The 1.4.5 release is currently a canary: CI tracks Bun's rolling canary, while the Docker image pins a tested canary digest. Replace both with the stable 1.4.5 release when available.

## Quick start (standalone server)

The standalone server needs a writable media directory and a reachable `tgdl-faces` sidecar. This creates a local data layout and starts the Rollcall API on loopback at <http://127.0.0.1:8012>. The standalone server is API-only; the browser UI is the SvelteKit client in `web/` (see [Browser UI](#browser-ui)):

```bash
mkdir -p data/media
ROLLCALL_DATA_DIR="$PWD/data" \
ROLLCALL_MEDIA_DIR="$PWD/data/media" \
bun run start
```

Set `HOST` to a non-loopback address only together with `INDEXER_AUTH_TOKEN` or browser password auth; the server rejects an exposed, unauthenticated bind. See [Config](#config-env-vars) for the sidecar and storage settings.

## Docker setup

The supplied Compose file mounts host `./data` at `/data`, with media in `/data/media`. It requires `INDEXER_AUTH_TOKEN`, even when browser password authentication is configured.

1. Copy `.env.example` to `.env` if needed. Set a long random `INDEXER_AUTH_TOKEN`.
2. Set `ROLLCALL_SIDECAR_URL` to a URL reachable **from the container**. For a sidecar on the host, use `http://host.docker.internal:8011`; the copied example's loopback URL points inside the container and must be changed.
3. Create the data directory and give the container user (UID/GID 1001) write access:

   ```bash
   mkdir -p data/media
   sudo chown -R 1001:1001 ./data
   ```

4. Start the service and check dependency health:

   ```bash
   docker compose up -d --build
   curl -i http://127.0.0.1:8012/health
   ```

Compose publishes the API on port 8012 and the web UI on port 8013, on host interfaces by default. Put a same-origin reverse proxy in front of both, as described in [SvelteKit web client](docs/SVELTEKIT.md), then sign in using the configured token or browser password. It reads `.env` for interpolation, but only forwards variables listed in `docker-compose.yml`; add other overrides to its `environment` section. For browser access over plain local HTTP, set `ROLLCALL_COOKIE_SECURE=false`; use `true` behind HTTPS. See [operations](docs/OPERATIONS.md) before upgrades.

## Usage

```js
// Set configuration before requiring the package; modules capture it at load time.
process.env.ROLLCALL_SIDECAR_URL = 'http://127.0.0.1:8011';
process.env.ROLLCALL_DATA_DIR = '/path/to/your/data';
process.env.ROLLCALL_MEDIA_DIR = '/path/to/your/media';

const { faceIndexer, mediaMeta, createFaceRoutes } = require('@buluma/rollcall');

// Mount the routes on your Express app, e.g. under /api/media:
app.use(
  '/api/media',
  createFaceRoutes({
    mediaDataDir: process.env.ROLLCALL_MEDIA_DIR,
    scanMediaDir, // (dir, base, out[]) => void — your media file scanner
    mediaExts, // Map of extension -> 'image' | 'video'
    facesDir: faceIndexer.FACES_DIR,
    mediaThumbsDir: mediaMeta.THUMBS_DIR, // optional — serves TikTok cover/avatar thumbs
    facesBuildIndex: faceIndexer.buildIndex,
    facesStatus: faceIndexer.getStatus,
    getPersons: faceIndexer.getPersons,
    getFaceCoverage: faceIndexer.getFaceCoverage,
    getDuplicatePersonSuggestions: faceIndexer.getDuplicatePersonSuggestions,
    getPersonWithFaces: faceIndexer.getPersonWithFaces,
    resolvePersonPath: faceIndexer.resolvePersonPath, // resolves /person/<slug> links
    rejectFace: faceIndexer.rejectFace,
    reassignFace: faceIndexer.reassignFace,
    unpinFace: faceIndexer.unpinFace,
    setFaceCover: faceIndexer.setFaceCover,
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

The example includes the required callbacks and optional crop/thumbnail paths. `createFaceRoutes()` validates required options when mounted. The host supplies `app`, `scanMediaDir`, `mediaExts`, and `allMediaFiles`, and owns authentication for its API and media-file mounts. See `server.js` for the complete standalone wiring, including optional favorites, collections, and maintenance callbacks.

`buildIndex()` resolves with an outcome rather than throwing, so a caller driving its own retry loop doesn't have to infer one from `getStatus()`:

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
| `ROLLCALL_PHOTO_SIDECAR_URL`     | `ROLLCALL_SIDECAR_URL`            | Sidecar that picks photos for photo sets, so that indexing does not compete with them. It needs the same models but no OCR, and can be slower                                                                              |
| `ROLLCALL_PHOTO_BACKUP_URL`      | unset                             | Sidecar that picks photos while the one for photos does not answer. It can be `ROLLCALL_SIDECAR_URL` when photos have their own                                                                                            |
| `ROLLCALL_SIDECAR_TIMEOUT_MS`    | `60000`                           | Per-request timeout to the sidecar                                                                                                                                                                                         |
| `ROLLCALL_CLUSTER_TIMEOUT_MS`    | `300000`                          | Timeout for grouping all faces                                                                                                                                                                                             |
| `ROLLCALL_CLUSTER_EPSILON`       | `0.98`                            | DBSCAN eps for person clustering                                                                                                                                                                                           |
| `ROLLCALL_CLUSTER_MIN_POINTS`    | `2`                               | DBSCAN min points                                                                                                                                                                                                          |
| `ROLLCALL_PRIMARY_PATH_MODE`     | `false`                           | Send file paths instead of base64 to `/detect` (only if sidecar shares your filesystem)                                                                                                                                    |
| `ROLLCALL_SCAN_VIDEO`            | `true`                            | Whether to sample frames from videos                                                                                                                                                                                       |
| `ROLLCALL_VIDEO_MAX_FRAMES`      | `3`                               | Max frames sampled per video                                                                                                                                                                                               |
| `ROLLCALL_VIDEO_MIN_SPACING_SEC` | `2`                               | Min spacing between sampled frames                                                                                                                                                                                         |
| `ROLLCALL_MAX_FACES_PER_PERSON`  | `0` (no limit)                    | How many faces of one person stay in the index. An index that is already larger needs `scripts/limit-faces.js` first, see [operations](docs/OPERATIONS.md)                                                                 |
| `ROLLCALL_CLIP_SEARCH`           | `true`                            | Embed every media file with the sidecar's CLIP model in the background (every 10 minutes) so Library search can rank by what's in the picture (`/media-list?smart=1`). `false` stops the background embedding              |
| `ROLLCALL_VAULT_TRASH_DAYS`      | `7`                               | How long a deleted Vault file can be restored. The Vault trash page shows it, and `scripts/prune-vault-trash.js` deletes what is older. Recordings that Rollcall removes by itself are kept for 1 day.                     |
| `ROLLCALL_CLIP_BATCH_SIZE`       | `1`                               | Set to 2–8 to opt into CLIP backfill batches. Rollcall pauses between requests and falls back to paced single-image requests on older sidecars.                                                                            |
| `ROLLCALL_OCR_SEARCH`            | `true`                            | Read on-screen text in the background (every 10 minutes) with the sidecar's Apple Vision OCR (`/ocr-vision`, macOS only): photos, plus video frames at 1, 4 and 8 s. Library search then also matches it. `false` stops it |
| `TIKWM_API_KEY`                  | unset                             | Optional metered provider for Following lookups without an export and profile listing without yt-dlp                                                                                                                       |
| `TIKWM_API_BASE_URL`             | `https://api.tikwmapi.com`        | Override for testing                                                                                                                                                                                                       |
| `TIKWM_FOLLOWING_USERNAME`       | `shadowwalker652`                 | Owner of the local Following export and default handle for `GET /tiktok/following`                                                                                                                                         |
| `LOG_FORMAT`                     | `text`                            | `json` makes every log line a single JSON object                                                                                                                                                                           |

Standalone-server-only (`bun run start`, see below — ignored when a host app embeds the library):

| Var                                  | Default     | Purpose                                                                                                                                                                                                                                                                                              |
| ------------------------------------ | ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `HOST`                               | `127.0.0.1` | Bind address. A non-loopback value requires token or browser password auth                                                                                                                                                                                                                           |
| `PORT`                               | `8012`      | Listen port                                                                                                                                                                                                                                                                                          |
| `INDEXER_AUTH_TOKEN`                 | unset       | Shared secret required on `/tiktok/*` and `/api/media/*` via `X-Indexer-Token`                                                                                                                                                                                                                       |
| `ROLLCALL_AUTH_PASSWORD_HASH`        | unset       | scrypt hash for browser sign-in; generate with `bun scripts/create-auth-hash.js`                                                                                                                                                                                                                     |
| `ROLLCALL_VAULT_PASSWORD_HASH`       | unset       | Second, independent scrypt hash that locks the Vault tab only; requires `ROLLCALL_SESSION_SECRET` too. Same generator as above                                                                                                                                                                       |
| `ROLLCALL_SESSION_SECRET`            | unset       | Secret used to sign browser sessions; use a long random value                                                                                                                                                                                                                                        |
| `ROLLCALL_COOKIE_SECURE`             | `false`     | Set `true` when HTTPS terminates in front of Rollcall                                                                                                                                                                                                                                                |
| `ROLLCALL_TELEGRAM_API_ID`           | unset       | Telegram app `api_id` from my.telegram.org; with `ROLLCALL_TELEGRAM_API_HASH` and `ROLLCALL_SESSION_SECRET` it turns on Send to Telegram. Unset hides the feature                                                                                                                                    |
| `ROLLCALL_TELEGRAM_API_HASH`         | unset       | Telegram app `api_hash` (32 hex characters); set together with `ROLLCALL_TELEGRAM_API_ID`                                                                                                                                                                                                            |
| `ROLLCALL_TELEGRAM_DESTINATION`      | `me`        | Where files go: `me` (Saved Messages), an `@username` or a numeric chat id                                                                                                                                                                                                                           |
| `ROLLCALL_CARD_PICTURES`             | `true`      | Show the whole frame on media cards instead of a square crop, made in the background. `false` stops that and shows the square thumbnails again. See [operations](docs/OPERATIONS.md)                                                                                                                 |
| `ROLLCALL_SCENE_SEARCH`              | `off`       | `store` prepares up to 12 extra pictures of each video over 60 s in the background. `search` also lets smart search use them. See [operations](docs/OPERATIONS.md)                                                                                                                                   |
| `ROLLCALL_SCENE_HOURS_UTC`           | unset       | Hours in UTC, such as `20-3`, in which photo imports from other apps do not hold up the pictures of `ROLLCALL_SCENE_SEARCH` and of the media cards. Unset is never. See [operations](docs/OPERATIONS.md)                                                                                             |
| `ROLLCALL_VAULT_TRASH_CLEANUP`       | `false`     | `true` deletes Vault files for good within about a day after `ROLLCALL_VAULT_TRASH_DAYS`. Needs `ROLLCALL_MEDIA_DIR`                                                                                                                                                                                 |
| `ROLLCALL_VAULT_TRASH_PHOTOS`        | `0`         | Photos, up to 6, saved to the Vault from each Vault video on its last day in the trash; the cleanup waits for them. See [operations](docs/OPERATIONS.md)                                                                                                                                             |
| `ROLLCALL_VAULT_RECORDINGS_START_GB` | unset       | Above this many GB of Hentai-Park recordings in the Vault, the oldest that are no favourites go to the trash and are deleted for good about two days later. Needs the next one, `ROLLCALL_VAULT_TRASH_CLEANUP` and `ROLLCALL_VAULT_TRASH_PHOTOS`. Unset is off. See [operations](docs/OPERATIONS.md) |
| `ROLLCALL_VAULT_RECORDINGS_STOP_GB`  | unset       | Where that stops. Must be below the start                                                                                                                                                                                                                                                            |
| `ROLLCALL_VAULT_RECORDINGS_HOURS`    | unset       | Hours that a new Hentai-Park recording has to become a favourite before it goes to the trash as well, with or without the size marks. Needs the same two settings. Unset is off                                                                                                                      |
| `ROLLCALL_VAULT_RECORDINGS_TELEGRAM` | unset       | Chat (`me`, `@username` or a chat id) that gets a copy of each recording Rollcall removes; it is not deleted before that. Needs Send to Telegram. Unset sends none                                                                                                                                   |
| `ROLLCALL_NTFY_URL`                  | unset       | ntfy topic URL for alerts: a media check found missing files or unreadable storage, or it, the Vault trash cleanup, trash photos or the cleanup of old recordings failed. Unset sends none                                                                                                           |

## Core modules

- `lib/faceIndexer.js` — detection orchestration, SQLite-backed face-index access, person clustering/matching, face crop generation.
- `lib/faceRoutes.js` — Express router: `/persons`, `/face-coverage`, `/index-status`, `/index-faces`, `/persons/:id` (rename/merge/link/delete), `/face/:file` (crop static serve).
- `lib/faceSidecarClient.js` — HTTP client for the `tgdl-faces` sidecar contract.

## Standalone server (TikTok bridge + persons UI)

For clients that talk to this package directly over the network (e.g. `clipboard-vault-android` over Tailscale), run it as its own HTTP server:

```bash
HOST=100.x.y.z PORT=8012 INDEXER_AUTH_TOKEN=some-shared-secret bun run start
```

By default it binds to `127.0.0.1` only (a bare `bun run start` never accidentally exposes an unauthenticated API). Set `HOST` to your Tailscale address (or `0.0.0.0`) to actually serve remote clients — the process refuses to start on a non-loopback `HOST` unless token or browser password auth is also set.

For browser-only access, generate a password hash and configure it alongside a separate session-signing secret:

```bash
bun scripts/create-auth-hash.js
export ROLLCALL_AUTH_PASSWORD_HASH='the-generated-hash'
export ROLLCALL_SESSION_SECRET="$(openssl rand -base64 48)"
export ROLLCALL_COOKIE_SECURE=true # when HTTPS terminates at Caddy or another proxy
```

The UI signs in with an HttpOnly, SameSite session cookie. Automation clients can continue using `X-Indexer-Token`; browser state-changing requests include a CSRF token automatically.

### TikTok Following and downloads

The Docker image includes `yt-dlp` and `gallery-dl`. For a standalone install, set `TIKTOK_YTDLP_PATH` and `TIKTOK_GALLERY_DL_PATH` to the installed executables. Rollcall uses yt-dlp to list public profile posts and resolve video downloads, gallery-dl for known photo URLs, and the free `tikwm.com` endpoint for missing video metadata and download fallback. Profile stats come from TikTok's public profile page when available.

Open **Downloads → Backfills & monitoring** (`/downloads?tab=profiles`, also linked from Following) to queue a backfill or opt into regular checks, at most hourly, of a profile’s newest 20 posts. Date filters include both UTC days within the requested listing (up to 1,000 posts with yt-dlp or 300 with TikWM). The standalone server stores the listing and remaining post IDs in SQLite. An interrupted listing starts over. Once listed, unfinished posts resume automatically after restart; scheduled work waits five minutes after the server starts, so a crash-looping server never reaches the providers. Pause and cancel allow active transfers to finish and keep saved files. After three automatic retries, resume a failed backfill manually.

The scheduler shares the manual and favorites lock, exclusions, indexing and run history. A manual or favorites download does not wait for a whole scheduled job: the job stops after its in-flight posts, hands over the lock and resumes its remaining posts afterwards without using a retry attempt. Transfer limits apply on the next profile run. Bandwidth is divided across configured workers and covers media bytes, excluding metadata and thumbnails. A rate limit defers profile work for at least one minute and honors longer Retry-After values up to one hour. Only scheduled jobs stop on a rate limit; single-post downloads, such as the Clipboard Vault app, and manual or favorites downloads keep falling back to the other providers. When a Vault password is configured, unlock it to manage schedules or read shared progress and history. Already authorized schedules continue in the background while locked. A rate limit also stops a favorites run from listing its remaining profiles.

Request your data in JSON format from TikTok, extract the export, and set `TIKTOK_FOLLOWING_EXPORT` to the JSON file containing `FollowingList`. A JSON array of handles also works. Set `TIKWM_FOLLOWING_USERNAME` to the owner of that export. For Compose, save the file as `./data/tiktok-following.json` and set `TIKTOK_FOLLOWING_EXPORT=/data/tiktok-following.json`. The Following tab opens the saved SQLite snapshot. After replacing the file, choose **Refresh following**. Keep the export in your data directory, outside the media directory.

**Load following** opens the saved list for that handle, fetching it on the first visit. **Refresh following** checks the configured source. **Load more** shows the next 30 saved accounts without a request. Once all of them are shown, **Fetch more from TikTok** requests a larger TikWM page, up to 500 accounts. The standalone server stores observations and changes per owner in SQLite. A failed refresh retains the last successful result. Library links are recalculated each time. Following does not change favorites or start downloads. Avatars in a saved list come from its last sync; one that no longer loads shows a blank placeholder until the next Refresh. While TikWM is rate limiting downloads, Refresh and a first visit wait instead of calling it, and the saved list is shown.

**Following history** shows observation times. The first complete list establishes a baseline for additions. Rollcall uses stable account IDs for renames and refollows. A handle-only export cannot establish a rename or prove an unfollow. Accounts absent from a partial result or export remain visible with their last seen date. Only a newer complete TikWM response for the same owner ID can establish an unfollow. The UI uses `mode=saved` or `mode=refresh` on `GET /tiktok/following`. Omitting the mode retains the live page-sized API. A sync can only mark accounts unfollowed when it returns at least one account and its total matches the owner's following count. If a handle turns out to belong to a different TikTok account, its earlier history is kept under the old account ID rather than overwritten.

The standalone server always mounts TikTok routes. Media routes require `ROLLCALL_MEDIA_DIR`; the table below covers commonly used endpoints:

| Route                                | Method | Body/Params                                                                     | Response                                                                                                                                                                                                                                                                                                                            |
| ------------------------------------ | ------ | ------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/health`                            | GET    | —                                                                               | `{ ok, checks: { server, mediaDir?, storage?, sidecar?, sidecarError? } }` — 503 if `ROLLCALL_MEDIA_DIR` is set but unreadable, storage is unhealthy, or the sidecar is unreachable                                                                                                                                                 |
| `/tiktok/resolve`                    | POST   | `{ url, quality?: 'hd' }`                                                       | Resolved no-watermark video URL + candidates (no server-side download/storage)                                                                                                                                                                                                                                                      |
| `/tiktok/download`                   | POST   | `{ url, quality?: 'hd' }`                                                       | Downloads the resolved video/photos into `ROLLCALL_MEDIA_DIR` and kicks off face-indexing on them. 503s if `ROLLCALL_MEDIA_DIR` isn't set                                                                                                                                                                                           |
| `/tiktok/refresh-meta`               | POST   | `{ limit?: 1-50, default 15 }`                                                  | Re-resolves already-downloaded files' `sourceUrl` and merges fresh stats, author and description into SQLite — oldest-refreshed first, one request every 1.5s. Meant for a periodic cron hit, not the UI                                                                                                                            |
| `/tiktok/download-profile`           | POST   | `{ username, limit?: 1-300 (1-1000 with yt-dlp), default 100, quality?: 'hd' }` | Downloads a TikTok profile's recent posts (skips anything already in the library by video id). Uses yt-dlp when configured                                                                                                                                                                                                          |
| `/tiktok/download-favorites`         | POST   | `{ limit?: 1-300 (1-1000 with yt-dlp), default 20, quality?: 'hd' }`            | Same as `/tiktok/download-profile`, run for every favorited person (People grid's ★) with a known handle — an incremental "anything new since last time" check, not a full backfill, so its default `limit` is much smaller. Meant for a periodic cron hit, not the UI. Shares its in-progress lock with `/tiktok/download-profile` |
| `/tiktok/download-profile/status`    | GET    | —                                                                               | Current profile/favorites download progress, or `{ running: false }` when idle. 403 while a configured Vault is locked                                                                                                                                                                                                              |
| `/tiktok/download-history`           | GET    | —                                                                               | The newest-first summaries of the 20 most recent finished profile/favorites download runs, from the SQLite history (kept for 90 days). 403 while a configured Vault is locked                                                                                                                                                       |
| `/tiktok/downloads`                  | GET    | `?run=&profile=&outcome=&offset=`                                               | One page (50) of per-post download attempts with their earlier attempts, per-profile sync stats, run summaries and live progress. 403 while a configured Vault is locked                                                                                                                                                            |
| `/tiktok/downloads/retry`            | POST   | `{ run, id? }`                                                                  | Retries a run’s failed or interrupted posts (or one post or profile by `id`). Shares the download lock: 409 while another download runs, 404 when nothing matches                                                                                                                                                                   |
| `/tiktok/profile/:username`          | GET    | —                                                                               | Public profile stats + recent videos                                                                                                                                                                                                                                                                                                |
| `/tiktok/profile-summary/:username`  | GET    | —                                                                               | Public profile summary without the post list                                                                                                                                                                                                                                                                                        |
| `/tiktok/following`                  | GET    | `?username=<handle>` optional                                                   | Loads the configured owner’s export or uses the legacy provider                                                                                                                                                                                                                                                                     |
| `/api/media/upload`                  | POST   | multipart `files` (up to 50, 1 GiB each); optional `handle`, `sourceUrl`        | Takes up to 10 GiB per request. Validates images/videos, hashes them with SHA-256, stores vault metadata, deduplicates active items, and queues face indexing. Moves a matching Library file into the Vault instead (`duplicate: true`). An optional `handle` attributes new files to that account's person, like a TikTok author   |
| `/api/media/vault/telegram-copies`   | POST   | `{ uploads: [...] }` (1–200), the 10 hex digits in Hentai-Park file names       | Notes that Telegram has every part of those recordings, so Rollcall sends no copy of its own. Always `{ ok: true }`, also for unknown ones and while the Vault is locked                                                                                                                                                            |
| `/api/media/photo-sets`              | GET    | `?url=` a library video                                                         | The photo set being made or awaiting approval for that video, with previews, or `null`. A video in the Vault trash is `/api/media/vault/trash/:id`                                                                                                                                                                                  |
| `/api/media/photo-sets/current`      | GET    | —                                                                               | Every photo set held, oldest first: its video (with a `name` when that is in the Vault trash), state (`queued`, `running`, `ready` or `failed`), progress and photo count, without previews. Sets of Vault videos are left out while the Vault is locked                                                                            |
| `/api/media/photo-sets`              | POST   | `{ url }`                                                                       | Queues picking photos from a video (`202`), also one in the Vault trash (`url` as above), using the sidecar's `/detect`, `/detect-objects` and `/embed-image`. One set is made at a time; `409` when 10 are already held                                                                                                            |
| `/api/media/photo-sets/import`       | POST   | multipart `files` (one video, 1 GiB), `count` (1–20); optional as for `upload`  | For an uploading app: saves up to `count` photos to the Vault without review, skipping ones it has, and drops the video. Answers `202` with an `import` to poll. Imports wait for photo sets; `503` when 3 are unfinished                                                                                                           |
| `/api/media/photo-sets/import/:id`   | GET    | —                                                                               | The import's state (`queued`, `running`, `done` or `failed`), progress, and how many photos were saved or duplicates. `404` after a restart                                                                                                                                                                                         |
| `/api/media/photo-sets/:id/save`     | POST   | `{ photos: [0, 2] }` positions in the set                                       | Saves the chosen photos next to the video, in the Vault if the video is there or in its trash, and queues them for indexing                                                                                                                                                                                                         |
| `/api/media/photo-sets/:id`          | DELETE | —                                                                               | Cancels or discards the set, or takes it out of the queue                                                                                                                                                                                                                                                                           |
| `/api/media/image-quality`           | GET    | `?url=` a library image                                                         | Scores from 0 to 1 for sharpness, exposure, noise, composition and faces, each with what was measured, and the image's size. Measured on request with the sidecar's `/detect`. Without faces, `face` is `{ present: false, score: null, faces: [] }`. A Vault image answers `404` like a missing one while the Vault is locked      |
| `/api/media/vault/adopt`             | POST   | `{ urls: [...] }` (up to 200)                                                   | Registers existing media in place, hashes it, skips active hash duplicates, and preserves the source files                                                                                                                                                                                                                          |
| `/api/media/vault/items`             | GET    | `?deleted=true\|false`                                                          | Lists durable vault records and their upload/index lifecycle state                                                                                                                                                                                                                                                                  |
| `/api/media/vault/items/:id/restore` | POST   | —                                                                               | Restores a soft-deleted vault item and queues it for indexing                                                                                                                                                                                                                                                                       |

If `INDEXER_AUTH_TOKEN` is set, `/tiktok/*` and `/api/media/*` require an `X-Indexer-Token` header matching it.

Deleting a media file (`DELETE /api/media/media` or `/media/batch`) moves uploaded vault items into the data directory's `.vault-trash/` recovery area and records them in SQLite; legacy files retain their existing permanent delete behavior. It also permanently excludes a deleted item's TikTok video/photo id in SQLite — without this, `/download-profile`/`/download-favorites` only dedup against what's _currently_ stored in SQLite, so a deleted file's post would just look new again on the next run and get re-downloaded.

The Library shows only unvaulted media, while the dedicated Vault section shows only vaulted media. The underlying filters use `GET /api/media/media-list?vault=vaulted` or `vault=unvaulted`; each response also includes `vaultCounts` for the current search/tag/coverage scope. The Search page combines both and adds `minSize`/`maxSize` (bytes), `minDuration`/`maxDuration` (seconds) and `from`/`to` (Unix seconds of the post date) ranges, where the lower bound is included and the upper one is not, and sorting by `size-desc`, `size-asc`, `duration-desc` or `duration-asc`. `collection=<id>` limits the list to a smart album and `albumTag=` to a hashtag album; all other filters, counts and paging then apply within that album. `unwatched=1` keeps only videos that were not played to near their end, and `date=on-this-day&timeZone=` the files posted on today's day and month in earlier years. Files without a `vaultId` are legacy or externally downloaded media that has not been registered in the vault.

The Search page's **Likely outdoors** filter is `GET /api/media/media-list?place=outdoors`. Each file has an `outdoorScore`, and `outdoors` in the response counts the files that were looked at (`total`) and those with a stored CLIP vector (`embedded`). The cutoff and its measured precision are in `lib/outdoorScenes.js`; measure again before changing it or the CLIP model.

The Search page's "Seen on screen" tiles come from `GET /api/media/screen-labels` (`?vault=vaulted` or `vault=unvaulted` to look in one place): site addresses, @handles and a fixed list of app names that OCR read in at least three files, each with its `count` and up to three `covers`. A cropped or misread site address counts towards the common one it resembles, which is a guess. `media-list?label=` lists the files behind a label. While the Vault is locked, its files add no labels, counts or covers. A handle seen on screen is never used to decide who a file's author is.

The Slideshow reads `GET /api/media/slideshow`, which lists every playable file newest first with only its `url`, `type`, `person` (the author's handle, else their name) and `vaulted: true` for Vault files, unpaged. Captions come from `GET /api/media/media-details?url=…`, which takes the `url` parameter up to 20 times and returns each file's stored metadata without scanning the media directory. While the Vault is locked, both leave its files out, and `/slideshow` answers `vaultLocked: true` so the page can explain an empty Vault-only slideshow.

`lib/tiktokClient.js` and `lib/tiktokProfileScraper.js` (and the `/tiktok/resolve` / `/tiktok/profile` routes built on them) never write to disk, they only resolve URLs. `lib/tiktokDownload.js` and `/tiktok/download` are the one exception: they deliberately do download and save into `ROLLCALL_MEDIA_DIR`, see "Face-indexing API" below.

### Face-indexing API

Set `ROLLCALL_MEDIA_DIR` to a directory of photos/videos to also mount the face routes (under `/api/media`, matching `faceIndexer.js`'s baked-in crop-URL prefix) and media files (under `/media-files`):

```bash
ROLLCALL_MEDIA_DIR=/path/to/media ROLLCALL_DATA_DIR=/path/to/data bun run start
```

### Browser UI

The UI is a SvelteKit app in `web/`, deployed as its own service and served from the same origin as the API through a reverse proxy ([SvelteKit web client](docs/SVELTEKIT.md)). For local development, run the API as above and start the Vite dev server, which proxies API and media requests to port 8012:

```bash
cd web
npm ci
npm run dev
```

It lets you trigger a scan, browse detected persons as a grid of face crops, rename/merge/delete them, and search by name. API and media requests require authentication when configured. Browser password login uses an HttpOnly session cookie and CSRF protection. Token login stores the token in `localStorage` and a same-origin cookie for media requests. An optional separate Vault password controls access to registered vault items.

It also has a "paste a TikTok link" bar wired to `/tiktok/download`: submitting it downloads the resolved video (or photo-post images) into `ROLLCALL_MEDIA_DIR` and automatically kicks off indexing on the new file(s), same as clicking "Scan & index media".

The Add media dialog also supports direct browser uploads. Uploads are checked against their file contents (Sharp for images and container signatures for videos), assigned opaque collision-safe storage names, hashed for deduplication, and indexed asynchronously. Uploading remains successful when the face sidecar is unavailable; the vault record reports `queued`, `indexing`, `indexed`, or `failed` separately from the upload itself.

`lib/mediaScanner.js` is a minimal image/video directory walker for this standalone mode — host apps that embed `createFaceRoutes()` directly typically already have their own scanner and should keep using that instead. Its `listMediaDir()` gives the same answer for pages that only show the library, but re-reads only the folders that changed; pass it as the optional `listMediaDir` next to `scanMediaDir`. New, removed and renamed files show up at once, while a file overwritten in place can show its old size and date for up to a minute. Indexing, reconciliation and duplicate checks always use the full `scanMediaDir()`.

### Maintenance scripts

`scripts/resplit-persons.js` — one-time migration for persons indexed before a TikTok handle became the primary identity key (`lib/faceIndexer.js`'s `rebuildPersons()` handle boundary): re-derives every person from the already-indexed faces alone (no new detection), splitting any person whose faces span more than one handle. Also backfills `sourceHandle` on any face record detected before that fix shipped — those permanently carry no handle at all, even though their media metadata entry has always had the correct one, which without this backfill lets them keep re-matching their old (jumbled) person by plain embedding similarity instead of consolidating into the correct handle-keyed person. A normal scan won't do either of these on its own — `buildIndex()` only reruns person-building when something new was actually detected, so an already-fully-scanned library with an old jumbled person stays jumbled without it. Needs the same `ROLLCALL_DATA_DIR`/ `ROLLCALL_MEDIA_DIR`/`ROLLCALL_SIDECAR_URL` as the server itself:

```bash
bun scripts/resplit-persons.js            # dry run: reports what would change
bun scripts/resplit-persons.js --apply    # writes the split
```

A dry run leaves the SQLite face index untouched, but the reclustering it runs to produce the report still calls the same crop-selection logic a real scan does — cover-crop images under `.rollcall/` can get rewritten either way, independent of `--apply`. Refuses to run against a stale/version- mismatched index (would otherwise `--apply` an empty result over the real one) — run a normal scan first if it reports that.

`scripts/backfill-arrival-times.js` — one-time backfill for files that were already in the library when arrival tracking started, which have no arrival time and so sort last under the People page's "recently added" sort. Sets each such file's arrival time to its file modification time, marked `arrivalBasis: 'estimated'` (the media viewer shows "estimated from file date"), and marks the file reviewed so it does not flood the New media inbox. Files that already have an arrival time are never changed, and files no longer on disk are skipped, so it is safe to rerun. Needs the same `ROLLCALL_DATA_DIR`/`ROLLCALL_MEDIA_DIR` as the server:

```bash
bun scripts/backfill-arrival-times.js            # dry run: reports what would change
bun scripts/backfill-arrival-times.js --apply    # writes the estimates
```

`scripts/link-account-media.js` — one-time backfill for photo sets and uploads that arrived with a known account before the server put them on that account's person after each scan. Until then, a file without a detected face was on nobody's profile. An account that has no person gets one. Files that are no longer on disk are skipped, and TikTok downloads are left alone unless you pass `--downloads`. With that option only files that are on nobody are added, and an account without a person is left out when other files of it are on someone, because such accounts were often renamed. A file someone removed from its account's person is added again. Back up the database first and run it while no scan is running, with the same `ROLLCALL_DATA_DIR`/`ROLLCALL_MEDIA_DIR` as the server:

```bash
bun scripts/link-account-media.js            # dry run: reports what would be added
bun scripts/link-account-media.js --apply    # adds the files
bun scripts/link-account-media.js --downloads [--apply]  # TikTok downloads too
```

## Logging

Set `LOG_FORMAT=json` to make every log line (both this process's own request/queue logs and `faceIndexer.js`'s internal ones) a single JSON object, easier to grep/ship from a log file or container stdout than the default human-readable text. `GET /health` reports whether the sidecar and `ROLLCALL_MEDIA_DIR` are actually reachable (503 if not), not just that the process is up.

For data ownership, backup/restore, and common degraded-health recovery, see [operations](docs/OPERATIONS.md).

## Development checks

See [contributing](docs/CONTRIBUTING.md) for test, lint, formatting, browser smoke, and sidebar validation commands.
