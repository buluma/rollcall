# Contributing

Install dependencies and Chromium as described in the [README](../README.md). The browser UI is the SvelteKit client in `web/`, a separate Node deployment; the standalone indexer is API-only. See [SvelteKit web client](SVELTEKIT.md) for its service boundary and proxy contract. `index.js` exports library APIs for host applications; `server.js` is the default standalone Express server under Bun, and `bun-server.js` is the native Bun adapter. Both share standalone route and authentication policy. Storage uses `bun:sqlite` under Bun and `better-sqlite3` under Node.

Set environment variables before loading the package. Use a disposable data directory for development; run only one writer per directory. Face detection requires an external sidecar or test mocks. See [CLAUDE.md](../CLAUDE.md) for identity invariants.

## Checks

```bash
bun run test             # isolated unit/parity suites, followed by coverage smoke tests
bun run lint
bun run format:check
bun run test:node        # Node/Express HTTP contract; requires Node and its SQLite addon
bun run e2e:smoke        # creates its own fixture/server and checks the UI in Chromium
```

For a focused test or watch loop:

```bash
bun test ./tests/faceRoutes.test.js
bun test ./tests/faceRoutes.test.js -t "tag"
bun run test:watch
```

The browser suite runs every scenario by default, which is what CI does. Locally you can pass scenario names (spaces or commas, any case) to run only those against a fresh fixture and server; `--list` prints the names. Unknown names exit with status 2 before anything starts. The suite needs `web/build` (`npm run build` in `web/`).

```bash
bun run e2e:smoke -- --list
bun run e2e:smoke -- duplicates sidebar palette
```

Selected scenarios run in the full suite's order. A focused run is a debugging shortcut, not a substitute for the full run before a PR: in the full run, scenarios share one fixture.

`bun install` installs the Lefthook pre-commit hook, which formats staged files and lints staged JavaScript. Keep formatting changes scoped to edited files. The coverage thresholds and exclusions are defined in `bunfig.toml`.

Linting uses `bun lint`, which is built into Bun canary only; CI and the Docker image use canary. On a stable Bun, `bun run lint` and the pre-commit hook stop with a hint (`bun upgrade --canary`, or `bunx -p bun@canary bun lint --no-script` for a one-off) instead of recursing into the package's own `lint` script.

## Web stylesheet, favicon and fonts

`web/static/` holds `app.css`, `favicon.svg` and `fonts/`, served by the web service.

CI runs the Node/Express HTTP contract under Node 22, 24, and 26. A separate Bun job runs the full suite, cross-runtime parity checks, and coverage; browser smoke checks exercise badges, authentication controls, status, and navigation on the People and person pages.

The browser suite also checks mobile drawers (outside taps and navigation), desktop collapse persistence, viewport changes, and real Back/Forward navigation. Outage cases intercept status/count requests with HTTP 503 and network failures under a controlled browser clock, then verify the error state, that polling failures do not sign the user out, and recovery.

## Standalone HTTP policy

`lib/serverRoutes.js` defines the standalone health, authentication, vault, and sidebar endpoints and the protected API/file mounts for both runtimes. Keep new standalone endpoints there. Media and TikTok callbacks remain shared through their existing router factories; embedded Express consumers retain those APIs.

`lib/httpTransport.js` owns JSON decoding, the 1 MiB JSON limit, and the common result/cookie response contract. JSON bodies must be objects or arrays. Both servers return JSON errors for malformed bodies (400), oversized decoded bodies (413), and unsupported encoding (415), before route authentication. Compressed JSON accepts gzip, deflate, and Brotli; multipart uploads retain Formidable's existing streaming path and upload limits. Native request streams, listeners, and static file delivery stay in the Express and Bun adapters.
