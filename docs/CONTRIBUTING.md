# Contributing

Install dependencies and Chromium as described in the [README](../README.md). The current UI in `public/` uses plain HTML/CSS/JS; the new SvelteKit client is in `web/` and has a separate Node deployment. See [SvelteKit web client](SVELTEKIT.md) for its service boundary and proxy contract. `index.js` exports library APIs for host applications; `server.js` is the default standalone Express server under Bun, and `bun-server.js` is the native Bun adapter. Both share standalone route and authentication policy. Storage uses `bun:sqlite` under Bun and `better-sqlite3` under Node.

Set environment variables before loading the package. Use a disposable data directory for development; run only one writer per directory. Face detection requires an external sidecar or test mocks. See [CLAUDE.md](../CLAUDE.md) for identity invariants and browser-global conventions.

## Checks

```bash
bun run test             # isolated unit/parity suites, followed by coverage smoke tests
bun run lint
bun run format:check
bun run sidebar:check
bun run assets:check
bun run test:node        # Node/Express HTTP contract; requires Node and its SQLite addon
bun run e2e:smoke        # creates its own fixture/server and checks the UI in Chromium
```

For a focused test or watch loop:

```bash
bun test ./tests/faceRoutes.test.js
bun test ./tests/faceRoutes.test.js -t "tag"
bun run test:watch
```

`bun install` installs the Lefthook pre-commit hook, which formats staged files and lints staged JavaScript. Keep formatting changes scoped to edited files. The coverage thresholds and exclusions are defined in `bunfig.toml`.

## Shared sidebar changes

Edit `public/sidebar.html` and `public/auth-dialog.html`, then run `bun run sidebar:sync` to update both standalone pages. `bun run sidebar:check` fails if the generated sections drift. `public/sidebar.js` owns navigation, authentication controls, queue counts, status polling, and polling cleanup.

## Shared stylesheet, favicon and fonts

`web/static/` holds the source copies of `app.css`, `favicon.svg` and `fonts/`; production serves them from the web service. The legacy pages in `public/` use copies of the same files. Edit `web/static/`, then run `bun run assets:sync` to update `public/`. `bun run assets:check`, which CI runs, fails if they drift.

CI runs the Node/Express HTTP contract under Node 22, 24, and 26. A separate Bun job runs the full suite, cross-runtime parity checks, and coverage; browser smoke checks exercise badges, authentication controls, status, and navigation on both pages.

The browser suite also checks mobile drawers (outside taps and navigation), desktop collapse persistence, viewport changes, and real Back/Forward navigation. Outage cases intercept status/count requests with HTTP 503 and network failures, then verify recovery and retention of the last successful counts. A controlled browser clock checks polling across persisted `pagehide`/`pageshow` events, including refresh on restoration and prevention of duplicate polling timers.

## Standalone HTTP policy

`lib/serverRoutes.js` defines the standalone health, authentication, vault, and sidebar endpoints and the protected API/file mounts for both runtimes. Keep new standalone endpoints there. Media and TikTok callbacks remain shared through their existing router factories; embedded Express consumers retain those APIs.

`lib/httpTransport.js` owns JSON decoding, the 1 MiB JSON limit, and the common result/cookie response contract. JSON bodies must be objects or arrays. Both servers return JSON errors for malformed bodies (400), oversized decoded bodies (413), and unsupported encoding (415), before route authentication. Compressed JSON accepts gzip, deflate, and Brotli; multipart uploads retain Formidable's existing streaming path and upload limits. Native request streams, listeners, and static file delivery stay in the Express and Bun adapters.
