# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

See [contributing](docs/CONTRIBUTING.md) for the development workflow and
[operations](docs/OPERATIONS.md) for storage and deployment.

## Commands

```bash
bun install
bunx playwright install chromium   # profile scraping renders TikTok's WAF challenge page headlessly
bun run test                       # full Bun suite with coverage thresholds
bun test ./tests/faceRoutes.test.js      # one legacy-compatible suite
bun test ./tests/faceRoutes.test.js -t "tag"  # one test by name
bun run lint                      # bun lint
bun run lint:fix
bun run start                     # standalone server — see below
```

The full suite runs under Bun's test runner with per-file isolation and the repository's coverage thresholds. A small preload adapts remaining Jest-shaped CommonJS mocks and timer calls to `bun:test`; it is test-only and is not used by application code.

`bun install` installs Lefthook's pre-commit hook. It formats staged files with Bun, then runs Bun lint against staged JavaScript files.

## Two ways this code runs

This is a library (`index.js` exports `faceIndexer`, `createFaceRoutes`, `createTiktokRoutes`, etc. for a host app to mount) that also ships its own standalone server (`server.js`, `bun run start`) for clients that talk to it directly with no host app in between (e.g. over Tailscale). Most backend work touches `lib/`, which both entry points share; `server.js` itself is mostly wiring (auth, an index-queue drain loop, media file serving). The standalone server is API-only — the browser UI is the separate SvelteKit service in `web/` (see below) — read its top-of-file comment before touching it, it explains the loopback-only/`INDEXER_AUTH_TOKEN` gating.

This package does **not** run face detection itself — it talks HTTP to an externally managed ArcFace sidecar (the `tgdl-faces` contract: `GET /health`, `POST /detect`, `POST /cluster-packed` or, on an older sidecar, `POST /cluster`). `lib/faceSidecarClient.js` is the HTTP client; `ROLLCALL_SIDECAR_URL` points at it. Nothing in this repo can be exercised end-to-end without one running (or mocked).

## Person identity: handle-first, not clustering

The single most important architectural fact for `lib/faceIndexer.js`: **a Person is a known TikTok handle, not a DBSCAN face cluster.** A file with a resolved `author.handle` attaches directly to that handle's person — no embedding-distance judgment call. Face clustering (`matchExistingPerson()`, DBSCAN via the sidecar's `/cluster`) only decides identity for handle-less files (unresolvable author, manually-added media) and, within one handle's own faces, only picks a representative cover crop — never identity. Two handles being the same real person is always a manual "Merge into…" action, never automatic.

A person can also hold files linked by hand (`linkedMediaUrls`, always a subset of `mediaUrls`; see `createPerson()`/`linkPersonMedia()`), including a person with no faces at all. Any code that drops a person once their last face is gone must go through `retirePersonWithoutFaces()`, and linked files never count as overlap evidence in `matchExistingPerson()`. A scan only gives new faces to a faceless linked person when `matchLinkedPerson()` finds nothing to guess.

This replaced an earlier pure-clustering model after real production data got jumbled (one person's faces silently absorbed into another's) — see `mergePerson()`'s `mergedHandleAliases` field and `rebuildPersons()`'s handle-boundary grouping if you're touching person-building logic. `scripts/resplit-persons.js` is the one-time migration this required; it's also the tool to reach for if persons ever look jumbled again (dry-run by default).

A rebuild clusters the handle-less faces on their own, and separately only the accounts whose faces changed, for their cover (RC-149). Keep the two apart: which accounts need a cover must never affect how handle-less faces group. When a handle-less person's faces split, the largest part keeps the person and the other parts become new people. They must not go to the next nearest person.

Compare centroids with `lookDistance()`, never with plain `euclidean()` (RC-150). A stored centroid is an average, so it gets shorter the more a person's faces vary, and a short vector is within the cluster epsilon of nearly everyone.

The face-clustering fallback that's left (`matchExistingPerson()`'s mediaUrl-overlap phase, used when centroid distance misses) is fragile and has been tightened multiple times after real regressions. Its rule as it stands: a cluster only matches an old person via overlap when the shared files are a majority of **both** sides' own distinct files, and the candidate person has at least one file that isn't only-reachable-via-a-pin. Read the surrounding comments in `lib/faceIndexer.js` fully before changing any of that logic — several plausible-looking simplifications have already broken it in documented ways (a flat "any overlap," a flat "overlap >= 2," etc.), each defeated by a specific edge case (single-file newcomer clusters, fully-pinned persons).

## Data layout

Durable metadata lives in `ROLLCALL_DATA_DIR/rollcall.sqlite`: face-index tables,
media metadata, deletion tombstones, vault records, and operation history.
`.rollcall/` holds face crops, `.media-thumbs/` holds thumbnails, and
`.vault-trash/` holds soft-deleted vault files. Legacy JSON stores are imported
once and retained as `.migrated` backups. They are not the active storage.
`ROLLCALL_MEDIA_DIR` selects the source media directory and must be explicitly
set to enable the standalone media API and UI.

Deleting media records its TikTok id as a durable exclusion so subsequent
profile/favorites downloads do not silently fetch it again. See
[operations](docs/OPERATIONS.md) for migration and recovery rules.

## Frontend: SvelteKit in `web/`

The browser UI is a SvelteKit app in `web/`, run as its own Node process (adapter-node, Compose service `web` on 8013) behind the same-origin reverse proxy that sends `/api`, `/tiktok`, `/media-files` and `/health` to the indexer. It has its own `package.json`/`package-lock.json` (install with `npm ci` in `web/`); run `npm run check` there for svelte-check and `bun run e2e:smoke` from the root for the browser suite, which needs `web/build` (`npm run build` in `web/`). Each sidebar section is a route under `web/src/routes/`; shared pieces (`Sidebar`, `MediaBrowser`, `MediaCard`, `MediaViewer`, `rollcall-api.js`) live in `web/src/lib/`, imported as `#lib/…`. Styles are `web/static/app.css`. See [docs/SVELTEKIT.md](docs/SVELTEKIT.md) for the proxy contract and the viewer API.

The old `public/` plain-script frontend has been removed. `web/src/hooks.server.js` redirects old `/index.html?tab=…` and `/person.html?id=…` bookmarks to the matching routes.

**Gotcha that will break CI but pass locally**: the root test suite (`tests/`, `bun-tests/`) may import pure modules from `web/src/lib/` (e.g. `media-format.js`, `legacy-redirects.js`, `hover-play.js`), but CI's test jobs install only the root dependencies. Such a module must not import `@sveltejs/kit`, `svelte` or `$app/*` — keep the pure logic in its own file and import it from the Svelte/SvelteKit file. Locally it passes anyway because `web/node_modules` exists.

## Auth

The standalone server accepts `INDEXER_AUTH_TOKEN` or browser password auth
(`ROLLCALL_AUTH_PASSWORD_HASH` plus `ROLLCALL_SESSION_SECRET`). A non-loopback
bind requires at least one of these. Browser sessions use HttpOnly cookies;
state-changing session requests require CSRF validation. Token clients use
`X-Indexer-Token`; in token-only mode media requests can use the same-origin `indexer_token`
cookie, which is ignored once browser password auth is configured (the UI then clears any stored token).
An optional independent Vault password adds a separate gate for vault items.
Shared policy lives in `lib/httpAuth.js` and `lib/serverRoutes.js`.
The supplied Compose file additionally requires a token through interpolation.

## TikTok integration split

`lib/tiktokClient.js` and `lib/tiktokProfileScraper.js` never write to disk — they only resolve URLs / scrape profile data. `lib/tiktokDownload.js` is the one module that deliberately downloads and saves into `ROLLCALL_MEDIA_DIR`. `lib/tiktokRoutes.js` wires both: `/resolve` and `/profile*` are read-only, `/download`, `/download-profile`, `/download-favorites` write. `/download-profile` and `/download-favorites` share one in-progress lock (`downloadInProgress`) so a manual click and a cron tick can never overlap against tikwm's metered quota — `GET /tiktok/download-profile/status` exposes live progress for whichever of those two is currently running (one shared figure, not per-request, since there's no job-id concept). Scheduled backfills and monitors (`lib/profileScheduler.js`) hold the same lock but yield it between posts to `/download-profile`, `/download-favorites` and `/downloads/retry`, so a long backfill never makes the favorites cron get a 409. `POST /downloads/retry` also writes; download history lives in SQLite (`lib/downloadHistory.js`) and is pruned to 90 days.
