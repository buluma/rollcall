# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

```bash
bun install
bunx playwright install chromium   # profile scraping renders TikTok's WAF challenge page headlessly
bun run test                       # full suite (jest, testEnvironment: node)
bunx jest tests/faceRoutes.test.js       # one file
bunx jest tests/faceRoutes.test.js -t "tag"   # one test by name (grep on describe/it text)
bun run lint                      # eslint .
bun run lint:fix
bun run start                     # standalone server — see below
```

`bun run test` goes through `scripts/run-jest.js` (adds a Node flag conditionally, then execs Jest), so `bun run test -- <jest args>` also works, but `bunx jest ...` is simpler for targeting one file/test. Bun runs the standalone application and manages dependencies/scripts; Jest still runs on Node.js.

`bun install` installs Lefthook's pre-commit hook. It formats staged files with Prettier, then runs the existing ESLint command against staged JavaScript files; ESLint remains the repository's only lint tool.

## Two ways this code runs

This is a library (`index.js` exports `faceIndexer`, `createFaceRoutes`, `createTiktokRoutes`, etc. for a host app like MessageForge to mount) that also ships its own standalone server (`server.js`, `bun run start`) for clients that talk to it directly with no host app in between (e.g. over Tailscale). Most feature work touches `lib/` + `public/`, which both entry points share; `server.js` itself is mostly wiring (auth, an index-queue drain loop, static file serving) — read its top-of-file comment before touching it, it explains the loopback-only/`INDEXER_AUTH_TOKEN` gating.

This package does **not** run face detection itself — it talks HTTP to an externally managed ArcFace sidecar (the `tgdl-faces` contract: `GET /health`, `POST /detect`, `POST /cluster`). `lib/faceSidecarClient.js` is the HTTP client; `ROLLCALL_SIDECAR_URL` points at it. Nothing in this repo can be exercised end-to-end without one running (or mocked).

## Person identity: handle-first, not clustering

The single most important architectural fact for `lib/faceIndexer.js`: **a Person is a known TikTok handle, not a DBSCAN face cluster.** A file with a resolved `author.handle` attaches directly to that handle's person — no embedding-distance judgment call. Face clustering (`matchExistingPerson()`, DBSCAN via the sidecar's `/cluster`) only decides identity for handle-less files (unresolvable author, manually-added media) and, within one handle's own faces, only picks a representative cover crop — never identity. Two handles being the same real person is always a manual "Merge into…" action, never automatic.

This replaced an earlier pure-clustering model after real production data got jumbled (one person's faces silently absorbed into another's) — see `mergePerson()`'s `mergedHandleAliases` field and `rebuildPersons()`'s handle-boundary grouping if you're touching person-building logic. `scripts/resplit-persons.js` is the one-time migration this required; it's also the tool to reach for if persons ever look jumbled again (dry-run by default).

The face-clustering fallback that's left (`matchExistingPerson()`'s mediaUrl-overlap phase, used when centroid distance misses) is fragile and has been tightened multiple times after real regressions. Its rule as it stands: a cluster only matches an old person via overlap when the shared files are a majority of **both** sides' own distinct files, and the candidate person has at least one file that isn't only-reachable-via-a-pin. Read the surrounding comments in `lib/faceIndexer.js` fully before changing any of that logic — several plausible-looking simplifications have already broken it in documented ways (a flat "any overlap," a flat "overlap >= 2," etc.), each defeated by a specific edge case (single-file newcomer clusters, fully-pinned persons).

## Data layout

Everything lives under `ROLLCALL_DATA_DIR` (default `./data`): `rollcall-index.json` (persons + faces, the DBSCAN/handle state above), `media-meta.json` (per-file TikTok metadata — author, stats, caption, source URL), `.rollcall/` (face crop JPGs), `.media-thumbs/` (generated grid/cover/avatar thumbnails), `excluded-video-ids.json` (permanent delete tombstones — see below). `ROLLCALL_MEDIA_DIR` (falls back to `ROLLCALL_DATA_DIR`) is where `/media-files/<rel>` URLs actually resolve on disk, and setting it is what enables the standalone server's face API, UI and `/tiktok/download` at all.

Deleting a media file permanently excludes its TikTok video/photo id — without this, `/tiktok/download-profile`/`/tiktok/download-favorites` only dedup against whatever's _currently_ stored in `media-meta.json`, so a deleted file's post would just look new again on the next run and get silently re-downloaded.

## Frontend: plain scripts, no bundler

`public/` is plain HTML/CSS/JS loaded as `<script>` tags in a fixed order — no bundler, no modules. `common.js` and `lightbox.js` define functions that `app.js`, `person.js` (the per-person page), and every `<tab>-tab.js` consume as implicit globals. `app.js` is index.html's SPA-ish shell — `init()`/`switchTab()`, the DOM-element consts every tab needs, and state genuinely shared across tabs (`favoriteUrls`, `deleteMediaFile`, the persisted browse-state fields) — while each tab's own state and render logic lives in its own `public/<tab>-tab.js` (`people-tab.js`, `photos-tab.js`, `favorites-tab.js`, `duplicates-tab.js`, `following-tab.js`, `albums-tab.js`, `overview-tab.js`, `review-tab.js`), consuming those app.js-owned pieces as globals the same way `person.js` does.

**Gotcha that will break CI silently until you look at the right file**: those shared globals are enumerated explicitly in `eslint.config.js`'s `sharedBrowserGlobals` list, and `common.js` itself has a matching `/* exported ... */` comment at its top. Add a function to `common.js` meant for `app.js`/`person.js` to call, and forget either of those two places, and `bun run lint` fails with `no-undef` (in the consumer) or `no-unused-vars` (in `common.js`) — a real trap, easy to hit, easy to fix once you know both spots exist.

`app.js` and `person.js` duplicate a fair amount of near-identical UI (person cards, media cards, bulk-select bars, keyboard shortcuts) rather than sharing a component layer — that's a deliberate consequence of "no bundler," not an oversight; changes to one often need the mirrored change in the other (grep the other file for the same function/comment before assuming a fix is complete).

## Auth

`INDEXER_AUTH_TOKEN`, when set, gates `/tiktok/*` and `/api/media/*` via an `X-Indexer-Token` header. Plain `<img>`/`<video src>` requests can't carry a custom header, so the UI mirrors the token into a same-origin `indexer_token` cookie for those (`server.js`'s `requireAuth` checks both). The standalone server refuses to start on a non-loopback `HOST` unless this is also set.

## TikTok integration split

`lib/tiktokClient.js` and `lib/tiktokProfileScraper.js` never write to disk — they only resolve URLs / scrape profile data (ported from MessageForge's WhatsApp/Telegram bot code, stripped of the send/relay bits). `lib/tiktokDownload.js` is the one module that deliberately downloads and saves into `ROLLCALL_MEDIA_DIR`. `lib/tiktokRoutes.js` wires both: `/resolve` and `/profile*` are read-only, `/download`, `/download-profile`, `/download-favorites` write. `/download-profile` and `/download-favorites` share one in-progress lock (`downloadInProgress`) so a manual click and a cron tick can never overlap against tikwm's metered quota — `GET /tiktok/download-profile/status` exposes live progress for whichever of those two is currently running (one shared figure, not per-request, since there's no job-id concept).
