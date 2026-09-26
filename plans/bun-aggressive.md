# Plan: Aggressive Bun Runtime Migration

## Objective

Move the application **from Node.js runtime to Bun runtime**. The standalone
server and full test suite now run under Bun; test-only Jest-shaped APIs are
adapted through `bun:test`. Runtime migration does not require replacing every
Node-compatible package: retain `node:crypto` and any dependencies whose
replacement cannot preserve current behavior.

The goal is to run the application and test suite on Bun. Preserve externally
visible API, authentication, upload, and data behavior; replacing the HTTP,
database, upload, and test layers is not behavior-free. Keep `node:crypto` where
it provides required compatibility.

## Progress as of 2026-09-24

**Implemented in PR #183:** `bun run start` enters `Bun.serve()` in
`bun-server.js`; `server.js` retains `createApp()` for the existing Express
tests, while the exported routers remain Express-compatible for embedded
consumers. `lib/bunRouter.js` adapts the existing route callbacks to Bun
requests and responses. The standalone path has explicit
auth/CSRF policy, bounded JSON parsing, safe static-file resolution, and
streaming Formidable uploads. Formidable now uses a per-request temporary
directory so a rejected multipart request does not leave partial files.
`package.json`, `Dockerfile`, the CI e2e job, and the standalone README commands
use Bun. No dependencies were removed, so `bun.lock` was not regenerated.
The standalone Bun process uses `bun:sqlite` because Bun 1.4.2 rejects the
`better-sqlite3` native addon; Node consumers retain `better-sqlite3`. Both
drivers share the existing `rollcall.sqlite` file format and schema.

**Validated locally:** the Node baseline passed 36 suites and 480 tests;
`bun run lint`,
`git diff --check`, and `bun run e2e:smoke` passed. The Bun HTTP contract test
covers public/protected routes, token and browser-session auth, CSRF, a
Node-generated scrypt fixture, malformed and oversized JSON, a successful
upload, and rejection/cleanup when more than 50 files are supplied. Local Bun
was 1.4.3. Bun 1.4.2 passed the browser smoke and the populated-database
compatibility checks. GitHub Actions run 35853256211 passed the Node 20/22/24
test matrix, browser smoke, and Docker build/runtime smoke. A SQLite backup of
the populated local database opened in Bun 1.4.2; namespace hashes remained
unchanged after cross-runtime reads, Bun writes, JSON import, and a forced
rollback. `PRAGMA integrity_check` returned `ok`, WAL remained enabled, and
Node reopened the Bun-written copy. The original database file was unchanged.
`bun run format:check` still reports the pre-existing formatting difference in
`.coderabbit.yaml`; changed files pass Prettier.

**Phase 4 complete (merged in PR #224):** the default `bun run test` executes
all 36 former Jest suites plus 18 Bun-native suites without launching Jest.
Latest full run passed 722 tests and skipped three legacy tests that now have dedicated Bun-native
equivalents, across 54 files. `bun run test` then runs the focused Bun coverage
suite: 341 tests across 36 files, with 91.33% function and 93.06% line
coverage. Bun enforces thresholds per file, so the broad compatibility run is
not mixed into that coverage report. A fixture with 0% coverage exits nonzero
under the same gate, while the same test passes without coverage enabled. Jest
and `scripts/run-jest.js` have been removed; the Bun preload adapts remaining
Jest-shaped CommonJS mocks and async timer calls.

The four suites that
used Supertest now use native Fetch against ephemeral Express listeners, and
Supertest has been removed. All application Axios
call sites now use native Fetch, and Axios has been removed from
`package.json`/`bun.lock`. The downloader and TikTok transports are covered by
controlled stream, URL, status, timeout, redirect, and browser fixtures.
`lib/tiktokClient.js` uses native Fetch for TikTok
share-link redirects and resolver APIs; its request, timeout, status, and
form-body behavior is covered by Bun tests and the standalone route fixtures. The direct
`/tiktok/download` pipeline now runs through both route adapters with a
controlled Fetch stream and real downloader URL validation in
`tests/bunTiktokDownloadContract.test.js`; browser scraper fallback has a
controlled Playwright page test in `tests/tiktokProfileScraper.test.js`, plus
a real Bun + Chromium challenge-page smoke in `scripts/e2e-smoke.js`. PR #184 added local external-host fixtures for profile
summary, profile, resolve, and download-profile (already-downloaded post path).
It also fixed the Formidable file-limit cleanup race found by Node 22 CI.
Express remains a dependency for the exported embedded routers; decide
explicitly how to preserve that public API before removing Express.

**Phase 4 compatibility findings:** the initial Bun probe exposed module reset,
timer, request assertion, and detached indexing cleanup differences. The
CommonJS suite now uses a Bun-only preload for module factories and timer
advancement, the upload fixture waits for detached indexing to finish before
deleting its database, and behavior requiring true module reloads has a native
Bun counterpart. Three legacy copies are skipped only under Bun because those
same behaviors run in Bun-native suites. Explicit `./` paths prevent Bun's
substring test filters from selecting same-named files in both test folders.

**Migration status:** the planned standalone runtime migration and Bun test
runner work are complete and merged in PR #224. Remaining follow-up choices
are whether to drop Express's embedded-router compatibility API, replace the
bounded disk-backed Formidable upload path, or adopt Biome; none blocks running
Rollcall's standalone server and full test suite on Bun. PR #224 CI passed its
Node 20/22/24 matrix, Docker, and E2E checks.

---

## 1. Requirements Summary

| #   | Requirement                                   | Detail                                                                                  |
| --- | --------------------------------------------- | --------------------------------------------------------------------------------------- |
| 1   | Use `Bun.serve()` for standalone HTTP          | Express-compatible exported routers remain for embedded consumers                      |
| 2   | Use `bun:sqlite` under Bun                     | Validate database APIs; retain `better-sqlite3` for Node consumers                       |
| 3   | Replace Axios with native `fetch`              | Preserve status, timeout, redirects, streaming, URL params, and error classification    |
| 4   | Preserve upload parser behavior                | Keep bounded disk-backed Formidable parsing and cleanup/error contracts                 |
| 5   | Run tests with `bun test`                      | Jest removed after mock/reset/timer audit and compatibility coverage                    |
| 6   | Keep `node:crypto` for scrypt and HMAC        | Preserve current password encoding and timing-safe verification                         |
| 7   | Replace Express JSON middleware               | Parse JSON with an explicit 1 MiB streaming limit                                       |
| 8   | Consider Biome                               | Optional follow-up; ESLint/Prettier retained                                            |
| 9   | Rewrite `Dockerfile`                          | Bun becomes the runtime binary, not just the package manager                            |
| 10  | Update `package.json` dependencies            | Remove dependencies only after each replacement passes its compatibility gate           |
| 11  | Update CI pipeline                            | `.github/workflows/ci.yml` for Bun + `bun test`                                         |
| 12  | Update lint tooling (optional)                | Keep ESLint/Prettier initially; consider Biome separately                               |
| 13  | Update `scripts/create-auth-hash.js`          | Continue using shared `lib/auth.js`; run under Bun                                      |
| 14  | Verify backward compatibility                 | Use copies of SQLite/JSON data and representative existing password hashes              |

---

## 2. Current State vs Target State

### Current Toolchain

```
bun (package manager + runtime + test runner) → Bun.serve() (standalone HTTP)
  → Express-compatible embedded routers → bun:test with compatibility preload
  → bun:sqlite, native fetch, formidable, sharp, jsdom, playwright
```

### Target Toolchain

```
bun (package manager + standalone runtime + test runner) → Bun.serve() (HTTP)
  → Express-compatible embedded routers → test-only bun:test Jest API bridge
  → bun:sqlite, fetch() built-in, sharp, jsdom, node:crypto compatibility
```

---

## 3. File-by-File Changes

### 3.1 Removed after migration

| File                  | Reason                                                         |
| --------------------- | -------------------------------------------------------------- |
| `scripts/run-jest.js` | Removed after the full Bun suite passed |

### 3.2 Rewrite

#### `server.js` and `bun-server.js`

**Implemented:** `server.js` dispatches its Bun CLI entry point to
`bun-server.js`, which uses `Bun.serve({ hostname, port, fetch })`. The shared
`fetch` handler implements route-specific authentication, CSRF, login rate
limits, request logging, and `Bun.file()` static serving. `lib/bunRouter.js`
handles route registration, parameters, bounded JSON parsing, and response
conversion. `server.js` still exposes `createApp()` for the existing Express
tests. Its route-option builders are shared with the Bun entry point so index
queue wiring stays aligned.

**Validated:** the differential suite compares status, body, content type,
redirects, cache control, cookies, query and method handling, successful and
duplicate uploads, duplicate scans, the upload index queue, TikTok profile
routes, direct media transfers, and browser scraper fallback against the
Express behavior. `createApp()` and Express-compatible routers remain available
for embedded consumers; removing that public compatibility path is a separate
decision, outside the completed standalone Bun runtime migration.

#### `faceRoutes.js` → route handler update

**Implemented:** `createFaceRoutes({ ... })` accepts a router factory. The
default still returns an Express router for host apps; standalone Bun passes
`createBunRouter` and `staticDirectory`. Business callbacks still use the
existing `req`/`res` surface through the adapter.

**Remaining considerations**:

- Multipart parser replacement is a separate decision. `Request.formData()` is
  not automatically equivalent to Formidable's bounded disk-backed parsing.
  Do not use it for production uploads until memory use and request limits are
  demonstrated safe; retaining Formidable is acceptable.
- Deterministic routes, successful and duplicate multipart uploads, and
  duplicate-scan/index-queue behavior are compared in
  `tests/bunExpressContract.test.js`. The same suite uses controlled local
  TikTok web, mobile API, and TikWM responses for profile-summary, profile,
  resolve, and the already-downloaded profile-download path. Direct media
  transfer and browser scraper fallback are covered by
  `tests/bunTiktokDownloadContract.test.js` and
  `tests/tiktokProfileScraper.test.js`, respectively.
- Keep the explicit 1 MiB JSON bound; multipart uses Formidable with a
  per-request disk directory and its existing 50-file / 1-GiB-per-file limits.

#### `tiktokRoutes.js`

The standalone server uses the same router factory adapter; embedded callers
still receive Express handlers. The `downloadInProgress` lock,
`queueForIndexing`, and download logic remain in place. Route checks cover
profile-summary, profile, resolve, and the already-downloaded
profile-download path. Direct media downloads and browser scraper fallback
have controlled regression fixtures; the embedded Express API remains for
compatibility.

#### `lib/sqliteStore.js`

The project currently uses CommonJS. The storage module selects `bun:sqlite`
under Bun and `better-sqlite3` under Node. This preserves the module exports and
the on-disk schema for existing embedded consumers.

```js
// Before
const Database = require('better-sqlite3');

// Bun runtime
const Database = require('bun:sqlite').Database;
```

The shared store uses `exec` for pragmas and schema setup, and both drivers
support its prepared statements and transaction wrapper. A cross-runtime test
opens a Node-created database in Bun, writes it, then reads the result in Node.
Keep `better-sqlite3` for embedded Node consumers; the full test suite now runs
under Bun.

#### `lib/auth.js`

Keep `node:crypto` for `scryptSync`, `createHmac`, `timingSafeEqual`, and
`randomBytes`. The password hash format and cryptographic behavior are existing
contracts. Do not substitute `Bun.password` (which does not provide a compatible
scrypt API) or `Bun.hash` (a keyed concatenation is not HMAC). Convert only if a
future migration proves byte-level compatibility and preserves constant-time
verification. `scripts/create-auth-hash.js` should use shared `hashPassword`
rather than duplicate hashing logic.

#### `scripts/create-auth-hash.js`

Keep `const { hashPassword } = require('../lib/auth')`; run the script with Bun
and do not duplicate the hashing implementation.

#### `package.json`

`@arkweid/lefthook` remains in `devDependencies` because it is a development
hook. Axios, Jest, and Supertest have been removed after their replacements
passed compatibility checks. Formidable remains for bounded disk-backed
uploads; `better-sqlite3` remains for Node and embedded consumers while Bun uses
`bun:sqlite`.

#### `scripts/run-jest.js`

Removed after the Bun runner migration passed. Remaining Jest-shaped test APIs
are provided by the test preload and do not depend on the Jest package.

### 3.3 Update (minor)

#### `package.json` scripts (after each runner/tool migration is proven)

```json
{
  "scripts": {
    "start": "bun run server.js",
    "test": "bun test --isolate ./bun-tests/*.test.js ./tests/*.test.js && bun run test:bun:smoke",
    "test:bun:smoke": "bun test --isolate ./bun-tests ./tests/appPanelState.test.js ./tests/personTiktokProfile.test.js ./tests/favoritesHierarchy.test.js ./tests/libraryHierarchy.test.js ./tests/maintenanceTab.test.js ./tests/personHierarchy.test.js ./tests/appDestructiveActions.test.js ./tests/appDuplicateSuggestions.test.js ./tests/appDuplicates.test.js ./tests/resplit-persons.test.js ./tests/keyboardDispatch.test.js ./tests/lightboxViewer.test.js ./tests/overviewViewer.test.js ./tests/uiFoundations.test.js ./tests/uiUxCompletion.test.js ./tests/bunServer.test.js ./tests/bunExpressContract.test.js ./tests/sqliteBunCompatibility.test.js --coverage",
    "test:watch": "bun test --watch --isolate ./bun-tests/*.test.js ./tests/*.test.js",
    "e2e:smoke": "bun run scripts/e2e-smoke.js",
    "lint": "eslint .",
    "lint:fix": "eslint . --fix",
    "format": "prettier --write .",
    "format:check": "prettier --check .",
    "prepare": "if git rev-parse --is-inside-work-tree >/dev/null 2>&1; then lefthook install; fi"
  }
}
```

#### Bun test configuration

`bunfig.toml` preloads `scripts/bun-jest-compat.js` for the CommonJS test
fixtures and enforces 60% function and line coverage. `bun run test` explicitly
passes both `./bun-tests/*.test.js` and `./tests/*.test.js` with `--isolate` and
`--coverage`; a temporary 0%-coverage fixture exited nonzero with coverage
enabled and passed without it. Bun does not enforce branch or statement
thresholds, so those Jest-only dimensions are no longer configured.

#### `.github/workflows/ci.yml`

```yaml
# Before: actions/setup-node + oven-sh/setup-bun + bun install + bun run test
# After: oven-sh/setup-bun + bun install + bun test (no node setup needed)
```

The workflow currently tests Node 20/22/24, has a separate e2e job with Node
setup, and builds/smoke-tests Docker. Decide whether Bun-only CI replaces the
runtime matrix or runs alongside it during transition. Retain checkout,
Playwright browser installation, Docker build/smoke test, and install
environment. Remove Node setup only from jobs that no longer run Node.

#### `Dockerfile`

**Before**: Installs Bun just for `bun install`, then
`CMD ["node", "server.js"]`.

**After**: Bun is the runtime. The base image changes from
`mcr.microsoft.com/playwright` to `oven/bun:1.4.2` (or keep Playwright base
image for Chromium and add Bun on top).

```dockerfile
FROM mcr.microsoft.com/playwright:v1.63.0-noble as base
# ... (same: ffmpeg, curl, etc.)

# Bun becomes the runtime, not just the package manager
ENV BUN_INSTALL=/opt/bun
RUN curl -fsSL https://bun.sh/install | bash -s -- bun-v1.4.2
ENV PATH="/opt/bun/bin:${PATH}"

WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production --ignore-scripts
COPY . .
RUN mkdir -p /data && chown -R pwuser:pwuser /app /data
USER pwuser

ENV HOST=0.0.0.0 PORT=8012 \
    ROLLCALL_DATA_DIR=/data \
    ROLLCALL_MEDIA_DIR=/data/media \
    NODE_ENV=production

EXPOSE 8012
CMD ["bun", "run", "start"]
```

#### `eslint.config.js` → `biome.json` (optional, separate change)

```json
{
  "$schema": "https://json.schemastore.org/biome.json",
  "files": { "include": ["**/*.js"] },
  "linter": {
    "enabled": true,
    "rules": { "recommended": true }
  },
  "formatter": {
    "enabled": true,
    "indentStyle": "tab",
    "lineEnding": "lf"
  }
}
```

If keeping ESLint, retain the current config and commands. Biome is a separate
tool migration with its own config and lint/format review; it is not Bun's
built-in linter and should not be bundled into the runtime migration.

### 3.4 Expected scope (validate under Bun)

| File                           | Why                                                                                                                              |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------- |
| `lib/faceIndexer.js`           | Mostly runtime-neutral, but validate Node built-ins, subprocess behavior, and file operations under the pinned Bun version.      |
| `lib/faceSidecarClient.js`     | Already uses `fetch`; validate timeout/abort, response parsing, and error behavior under Bun.                                    |
| `lib/tiktokClient.js`          | Uses native Fetch for short-link redirects and resolver APIs; status, timeout, and form encoding are contract-tested.              |
| `lib/tiktokDownload.js`        | Uses `downloadToFile` from resilientDownloader + `mediaMeta`. No Express/Node-specific code.                                     |
| `lib/resilientDownloader.js`   | Uses native fetch with manual, validated redirects and streamed writes; Bun 1.4 smoke and Node contract tests cover its transport boundary. |
| `lib/tiktokProfileScraper.js`  | Uses `axios`, `jsdom`, `playwright`. All available on Bun. `playwright` works via `bunx playwright`.                             |
| `lib/mediaMeta.js`             | SQLite migration is conditional on adapter/API compatibility.                                                                    |
| `lib/mediaScanner.js`          | Pure `fs`/`path`. No change.                                                                                                     |
| `lib/thumbnailer.js`           | Uses `sharp` (kept), `child_process` → Bun's `spawn`/`execFile`. No change.                                                      |
| `lib/vaultStore.js`            | SQLite migration is conditional on adapter/API compatibility.                                                                    |
| `lib/dedupScanner.js`          | Pure `ffmpeg`/`ffprobe` spawning. No change.                                                                                     |
| `lib/hashtags.js`              | Trivial regex extraction. No change.                                                                                             |
| `lib/logger.js`                | Uses `console.log`. No change.                                                                                                   |
| `lib/config.js`                | Uses `process.env`. Bun has `process.env`. No change.                                                                            |
| `lib/faceRoutes.js`            | Business logic unchanged; request/response wrapping changes (see §3.2).                                                          |
| `lib/tiktokRoutes.js`          | Same as faceRoutes.js.                                                                                                           |
| `public/*`                     | Unchanged — plain HTML/CSS/JS, no bundler.                                                                                       |
| `tests/**/*.test.js`           | Audit Jest APIs/mocks and Supertest contracts before choosing Bun test migration or retaining Jest temporarily.                  |
| `scripts/e2e-smoke.js`         | Runs under Bun and spawns `server.js` with `process.execPath` (the Bun executable in this script). Browser smoke passed locally. |
| `scripts/resplit-persons.js`   | Uses `faceIndexer`. No change.                                                                                                   |
| `scripts/prune-vault-trash.js` | Pure JS. No change.                                                                                                              |
| `Dockerfile`                   | Updated (see §3.3).                                                                                                              |
| `docker-compose.yml`           | Mostly unchanged — same env vars, same volumes.                                                                                  |
| `seccomp_profile.json`         | Unchanged.                                                                                                                       |
| `eslint.config.js`             | May stay or switch to biome.                                                                                                     |
| `.env`, `.env.example`         | Unchanged.                                                                                                                       |
| `README.md`                    | Standalone runtime and auth-hash commands updated; remaining contributor scripts need Bun validation.                            |
| `bun.lock`                     | Unchanged in the current runtime slice; regenerate only when dependency changes pass their compatibility gates.                  |

---

## 4. The `server.js` → `Bun.serve()` Architecture

### Retained Express test and embedding path

```js
const app = express();
app.use((req, res, next) => { /* logging */ next(); });
app.use(express.json({ limit: '1mb' }));
app.get('/health', (req, res) => res.json({ ok: true }));
app.use('/tiktok', requireAuth, requireCsrf, createTiktokRoutes(...));
app.use('/api/media', requireAuth, requireCsrf, createFaceRoutes(...));
app.use(express.static('public'));
app.listen(PORT, HOST);
```

### Implemented standalone Bun pattern

```js
const server = Bun.serve({
  hostname: HOST,
  port: PORT,
  maxRequestBodySize: 50 * 1024 * 1024 * 1024,
  fetch: createHandler(),
});
```

`createHandler()` in `bun-server.js` keeps public health/auth endpoints outside
the protected mounts and applies auth/CSRF to `/tiktok`, `/api/media`, and
`/media-files`. `lib/bunRouter.js` maps the existing route callbacks to web
`Request`/`Response` values. The 50-GiB server ceiling allows Formidable's
streaming 50-file / 1-GiB-per-file policy; JSON has a separate 1-MiB bound.
Validate the latter limit and upload behavior on pinned Bun 1.4.2 and in the
container before treating the implementation as production-ready.

---

## 5. Evaluate multipart parser replacement

### Current retained parser (in `faceRoutes.js`)

```js
const formidable = require('formidable');
const uploadTempDir = fs.mkdtempSync(path.join(mediaDataDir, '.rollcall-upload-'));
const form = formidable.formidable({ uploadDir: uploadTempDir, maxFiles: 50, maxFileSize: 1024 ** 3 });
form.parse(req, (err, fields, files) => { ... });
```

### Candidate only (must preserve bounds and disk-backed behavior)

```js
const formData = await req.formData();
const file = formData.get('files');
// Web File is not Formidable's temp-file record. This may buffer multipart data.
```

The existing endpoint accepts up to 50 files, each up to 1 GiB, validates media
types/extensions, writes to disk, handles duplicates, and queues indexing.
Document request limits, temp storage, partial-failure cleanup, and memory
behavior. Retain Formidable unless an alternative proves these contracts under
large multipart requests.

---

## 6. `axios` → `fetch`

### Current

```js
const { data } = await axios.post(url, body, { headers, timeout: 15000 });
```

### Target

```js
const response = await fetch(url, {
  method: 'POST',
  headers,
  body: JSON.stringify(body),
  signal: AbortSignal.timeout(15000),
});
const data = await response.json();
```

Bun's `fetch` requires explicit JSON encoding/decoding and does not reject for
non-2xx responses. For every Axios call, preserve URL parameter encoding,
timeouts/abort cleanup, redirect policy, response type and streaming, status
validation, and retry/error classification. The downloader controls redirects
and streams responses; do not simplify it without regression coverage.

Axios serializes JSON and exposes `response.data`; `fetch` requires explicit
body encoding and response parsing. Preserve each call site's transport and
error contracts rather than treating this as a mechanical rewrite.

**Implemented:** `lib/resilientDownloader.js`, `lib/tiktokClient.js`, and
`lib/tiktokProfileScraper.js` now use native Fetch. `lib/fetchTransport.js`
centralizes JSON parsing, query parameters, timeouts, and Axios-style status
errors for profile API calls. The Axios package and lock entry have been
removed after call-site compatibility tests passed.

---

## 7. Use `bun:sqlite` under Bun and retain `better-sqlite3` under Node

### Current

```js
const Database = require('better-sqlite3');
const db = new Database(DB_FILE);
db.pragma('journal_mode = WAL');
const row = db
  .prepare('SELECT value FROM json_store WHERE namespace = ? AND key = ?')
  .get(namespace, key);
```

### Bun runtime

```js
const Database = require('bun:sqlite').Database;
const db = new Database(DB_FILE);
db.exec('PRAGMA journal_mode = WAL');
const row = db
  .query('SELECT value FROM json_store WHERE namespace = ? AND key = ?')
  .get(namespace, key);
```

`lib/sqliteStore.js` selects the driver from the current runtime. Bun and Node
share the schema and on-disk database. `better-sqlite3` remains installed for
Node and embedded consumers. A copy of the populated database passed read/write
checks under both runtimes; namespace hashes were preserved, WAL stayed active,
transaction rollback worked, JSON migration created its backup, and the copy
passed `PRAGMA integrity_check` after close/reopen. Never run migration checks
against the original data directory.

---

## 8. Keep Node-compatible cryptography

Keep `node:crypto` under Bun for current scrypt hashes, HMAC signing, random
bytes, and timing-safe comparison. Do not use a plain hash as an HMAC or change
the encoded hash format. Test verification against redacted fixtures generated
by the current implementation; never commit production hashes or secrets.

---

## 9. `Bun.serve()` Features This Project Already Needs

| Feature        | Express (current)              | Bun.serve() (target)                                 |
| -------------- | ------------------------------ | ---------------------------------------------------- |
| JSON parsing   | `express.json()`               | Explicit bounded stream parser (1 MiB)               |
| Static files   | `express.static()`             | Explicit safe `Bun.file()` fallback/routes           |
| Route params   | `app.get('/persons/:id', ...)` | Bun route pattern or explicit dispatch               |
| Middleware     | `app.use(requireAuth)`         | Per-route policy in shared dispatch                  |
| File upload    | `formidable`                   | Keep until bounded disk-backed replacement is proven |
| Logging        | Custom middleware              | Custom middleware in fetch                           |
| Error handling | `app.use(err, ...)`            | Try/catch in fetch handler                           |

---

## 10. Implementation Phases

### Phase 1: Baseline and compatibility spikes

- [x] Record current API/auth behavior for health, auth status/login/logout,
      representative media/TikTok routes, static assets, and media-file access.
- [x] Inventory Jest usage (`jest.mock`, `doMock`, `resetModules`, fake timers,
      globals) and Supertest features; prove required equivalents before runner
      and dependency removal.
- [x] Pin the Bun version and confirm current server, SQLite, test, coverage,
      and install APIs against its official docs.
- [x] Prototype isolated `bun:sqlite` reads/writes/transactions against a copy
      of the database; prototype Bun execution of `node:crypto`, Playwright,
      sharp, and child processes.
- [x] Keep existing lint/format tools initially; do not combine formatter
      migration with runtime changes.

The initial audit covered 36 Jest suites: 67 `jest.resetModules`, 33
`jest.doMock`, 24 `jest.mock`, 242 `jest.fn`, 12
`jest.advanceTimersByTimeAsync`, and four files importing Supertest. All four
now use native Fetch in `bunTiktokDownloadContract.test.js`,
`faceRoutes.test.js`, `server.test.js`, and `tiktokRoutes.test.js`. Package and core-module
mocks need explicit compatibility checks. Bun documents `mock.module()` for CommonJS, test-file
isolation, fake timers, and line/function coverage thresholds. Branch and
statement coverage are not enforced by Bun. `bun-tests/auth.test.js` validates
pure crypto/session behavior, and the completed full regression gate runs under
Bun.

### Phase 2: Data and runtime compatibility

- [x] Select `bun:sqlite` under Bun and `better-sqlite3` under Node behind the
      shared `sqliteStore` API; retain the Node driver for embedded consumers.
- [x] Keep `node:crypto`; verify a fixed Node-generated scrypt fixture and
      session/CSRF behavior under the Bun standalone server.
- [x] Test schema, reads, writes, transaction rollback, WAL, JSON import/backup,
      integrity, and close/reopen on a disposable copy of the populated database.

### Phase 3: HTTP and network adapters

- [x] `server.js` startup → `Bun.serve()` in `bun-server.js` with shared
      auth/CSRF dispatch and safe static-file serving.
- [x] `lib/faceRoutes.js` — use the Bun router adapter for standalone requests;
      retain the Express router for embedding and keep Formidable streaming to
      disk with per-request cleanup.
- [x] `lib/tiktokRoutes.js` — use the same Bun router adapter for standalone
      requests while retaining the embedded Express router.
- [x] Translate Axios calls one module at a time, preserving status handling,
      timeout/abort behavior, query parameters, redirects, response bodies,
      stream backpressure, retries, and error classification.
- [x] `resilientDownloader.js` — native fetch preserves manual redirect
      validation, DNS/IP checks, timeouts, streaming, status classification,
      and candidate retry behavior. Verified with Jest fixtures and the Bun
      downloader smoke in `scripts/e2e-smoke.js`.
- [x] `lib/tiktokClient.js` — native fetch preserves the short-link redirect
      limit, provider status fallback, resolver timeout, and Musicaldown form
      body; local TikTok route fixtures cover the standalone Node/Bun servers.
- [x] Validate `tiktokProfileScraper.js` browser fallback and API paths under
      Bun using a local challenge page and TikTok API fixtures.
- [x] `lib/tiktokProfileScraper.js` — native Fetch transport preserves profile
      parsing, pagination, browser fallback, query parameters, timeouts, and
      error responses. `fetchTransport.js` tests request conversion.
- [x] `lib/tiktokDownload.js` — verified no direct Axios usage; its downloader
      dependencies still require their separate transport review.
- [x] `lib/mediaMeta.js` — require under Bun and verify metadata reads/writes
      against the shared disposable SQLite database.
- [x] `lib/vaultStore.js` — require under Bun and verify item writes/listing
      against the shared disposable SQLite database.

### Phase 4: Test runner and regression coverage

- [x] Port the remaining runtime-neutral suites and add Bun equivalents for
      process-facing suite contracts after the API inventory; preserve module mock
      isolation, reset behavior, timers, and cleanup guarantees. The pure auth
      suite and the static/browser-stub accessibility audit now run from
      `bun-tests/` under `bun:test`; fourteen browser-stub suites and the
      `resplit-persons` CLI integration and two Bun/Express contract suites
      plus the `faceIndexer`, `faceSidecarClient`, `fetchTransport`, `tiktokClient`, and
      `resilientDownloader`, `mediaScanner`, `thumbnailer`, `dedupScanner`,
      `vaultStore`, `mediaMeta`, `tiktokDownload`, `tiktokProfileScraper`, and
      `tiktokRoutes` suites also run under Bun. The `faceIndexer` ports cover
      pure confidence/quality scoring, saved-collection persistence, edits
      during clustering, unidentified-person flags after a CommonJS module
      reload, and build-index flows using `mock.module()` for the sidecar:
      successful indexing, busy/fatal outcomes, transient/permanent failures,
      missing-file retry, legacy indexed-URL backfill, and three build-scan
      race cases: preserving a rename and duplicate dismissal, avoiding
      resurrection of a file deleted during another detection, and skipping a
      file deleted before its own detection resolves. Duplicate-person
      suggestions now cover close/far centroids, dismissal across module reload,
      and the confidence floor. Media and person favorites cover toggles,
      invalid input, persistence, deletion, merge, and rebuild preservation.
      Media deletion also covers retaining a person with surviving faces,
      cleaning the deleted face crop, and the per-person face-detail response.
      The face-review mutations cover reject/reassign behavior, cover-photo
      overrides and reset, last-face cleanup, and clearing a person pin without
      moving the face before the next scan.
      Deeper rebuild cases now have dedicated Bun module-mock ports. The
      face-route batch retry, direct TikTok transfer parity, and SQLite
      migration compatibility also run under Bun. The smoke command uses
      Bun's `--isolate` option so one suite's temporary module stubs cannot leak
      into another; CI runs it alongside the full Bun regression gate. Bun's
      configured coverage gate is 60% per file for functions and lines, and
      applies to the focused smoke suite run by `bun run test`. Bun ports also
      cover rebuild cleanup when media files
      vanish outside the API, including a dangling person media URL whose only
      face is discarded for a malformed embedding, and handle-keyed person
      merges surviving rescans into either a handle-keyed or clustered person.
      A pinned face reassignment also stays out of reclustering and with its
      target through a subsequent real rebuild. Latest verified smoke: 341
      tests across 36 files,
      with 91.33% function and 93.06% line coverage in the configured scope.
- [x] Replace Supertest with a Bun server on an ephemeral port or a tested
      request adapter; keep assertions for status, headers, cookies, and bodies.
      Progress: `bunTiktokDownloadContract.test.js` now sends its Express
      request through native Fetch to an ephemeral listener. `faceRoutes.test.js`
      now uses the native Fetch request helper in `tests/helpers` against a
      per-request ephemeral Express listener. `server.test.js` now uses the
      same helper, including cookie-preserving agents and multipart uploads;
      `tiktokRoutes.test.js` uses its cached lazy request behavior for in-flight
      request checks. All four route suites run under Bun.
- [x] Compare Bun/Express auth/token/session/CSRF, public and protected routes,
      static paths, query/path parsing, validation errors, mutations, redirects,
      cache control, uploads and duplicate handling, duplicate scans, and the
      upload indexing queue. Malformed/oversized JSON comparisons assert shared
      status because parser error body formats are runtime-specific.
- [x] Compare TikTok profile-summary/profile/resolve and the already-downloaded
      profile-download path using local controlled responses for TikTok web,
      mobile API, and TikWM hosts.
- [x] Compare successful `/download` response and indexing callback behavior
      through Express and Bun route adapters with a controlled transfer fixture
      (`tests/bunTiktokDownloadContract.test.js`).
- [x] Compare successful direct `/download` media transfer against the Express
      baseline through the real `tiktokDownload` and `resilientDownloader`
      pipeline. Axios and DNS return controlled fixtures; production URL
      validation, redirect handling, and file streaming remain active.
- [x] Exercise the browser scraper fallback with a controlled Playwright page
      returning a TikTok SSR payload (`tests/tiktokProfileScraper.test.js`).
- [x] `scripts/e2e-smoke.js` — verified `bun run e2e:smoke` with Chromium.
- [x] Run the Bun smoke suite with configured coverage thresholds and verify
      that a separate fixture below the function threshold exits non-zero.
- [x] Fix test differences from `supertest` → native `fetch`; all 480 original
      source tests pass under Bun, except three cases replaced by native Bun
      equivalents in the full command.
- [x] Port the rebuild self-healing and malformed-face orphan-URL cleanup
      regressions to `bun-tests/faceIndexerModuleMock.test.js`; verify they pass
      under pinned Bun 1.4.2 and remain green with the full suite.
- [x] Port both handle-keyed merge/rescan regressions to Bun, including merges
      into a handle-keyed person and into a clustered person. Pinned Bun smoke
      and the full suite pass.
- [x] Port the pinned-face/rebuild regression: a manually reassigned face
      remains with its target while only unpinned and newly detected faces are
      sent to the clusterer.

The complete Bun command first runs 54 files: all former Jest suites and the
Bun-native ports. Latest pinned Bun 1.4.2 run: 722 passed, three legacy copies
skipped in favor of Bun-native equivalents, no failures; 2,047 assertions.
`bun run test` follows with the focused coverage suite (341 tests across 36
files, 91.33% function and 93.06% line coverage). A deliberately uncovered
fixture exited 1 with coverage enabled and 0 without coverage, proving the
configured per-file 60% gate is active. Bun does not implement branch or
statement thresholds; these dimensions are no longer configured.

### Phase 5: CI, container, and data verification

- [x] `bun run lint` passes; changed files pass Prettier. The repository-wide
      `bun run format:check` still reports the pre-existing `.coderabbit.yaml`
      formatting difference. Keep ESLint/Prettier for this migration and
      consider Biome separately.
- [x] `bun run test` — full 725-test Bun suite passes with configured function
      and line coverage thresholds; no Jest process or dependency remains.
- [x] `bun run start` — verified with pinned Bun 1.4.2; `/health` confirms the
      server and media directory, and the process tree contains Bun only.
- [x] `bunx playwright install chromium` — Chromium installed locally.
- [x] `bun run e2e:smoke` — end-to-end test passed.
- [x] Docker build and runtime smoke passed in GitHub Actions runs 35853256211
      and 35946784714.
- [x] Verify a copied populated SQLite database and JSON migration fixture
      open/migrate without changing the original data; compare namespace hashes,
      integrity, WAL, and rollback behavior.
- [x] Verify a fixed Node-generated scrypt fixture under Bun. Also checked the
      configured deployed scrypt hash in place under Bun: its encoding parsed
      and a deliberately incorrect candidate was rejected; the hash was not
      exported or logged.

### Phase 6: Polish and release readiness

- [x] Update `README.md` for the standalone Bun runtime and auth-hash command;
      review remaining contributor script commands after their Bun validation.
- [x] Update `bun.lock` after removing the unused Supertest dependency.
- [x] Retain ESLint/Prettier for this migration; reconsider Biome separately.
- [x] Review `.env.example`; no Bun-specific application environment variables
      are needed. Updated the auth-hash command to use Bun.
- [x] Optimize `Dockerfile` by copying the pinned Bun 1.4.2 executable from
      the official `oven/bun` image while retaining the Playwright base for its
      matching Chromium build and system libraries. Removed curl/unzip, which
      were only used by the Bun install script.
- [x] Rebuild and runtime-smoke-test the revised Dockerfile locally. The
      container serves the public page on Bun, reports its server and mounted
      media directory healthy, preserves token gating (401 without the token,
      200 with it), and runs only the Bun server process. The intentionally
      unreachable sidecar returns the expected degraded 503 health response.
- [x] Review `docker-compose.yml`; its runtime environment, volume, and
      networking settings remain compatible, so no changes were needed.
- [x] Update contributor commands in `README.md` and `docs/OPERATIONS.md` to
      invoke the Bun runtime.

---

## 11. Risk Assessment

| Risk                                            | Severity   | Mitigation                                                                                                                                    |
| ----------------------------------------------- | ---------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| **`bun:sqlite` differences/data compatibility** | **HIGH**   | Prototype against copied databases; compare transactions, WAL, result shapes, and close/reopen. Keep current driver if not equivalent.        |
| **Express auth/static/error semantics change**  | **HIGH**   | Route-by-route compatibility matrix; test public/auth/token/session/CSRF behavior, path traversal, headers, and error responses.              |
| **Multipart memory/resource limits change**     | **HIGH**   | Retain Formidable unless bounded streaming, temp-file cleanup, limits, and partial-failure behavior are proven.                               |
| **`fetch()` vs Axios transport/error handling** | **HIGH**   | Preserve redirect validation, streaming, timeouts, status validation, params, retries, and normalized errors per call site.                   |
| **Playwright/jsdom/sharp on Bun**               | **MEDIUM** | Exercise scraper, browser launch, image processing, and container native dependencies on the pinned runtime and target architecture.          |
| **Child-process behavior on Bun**               | **MEDIUM** | Validate spawn/timeout/exit handling and ffmpeg/ffprobe invocations used by production paths.                                                 |
| **`process.env` on Bun**                        | **LOW**    | Bun has `process.env`. Works identically.                                                                                                     |
| **Static serving differs from Express**         | **MEDIUM** | Test content types, cache/HEAD behavior, not-found handling, and traversal-safe path resolution.                                              |
| **Test compatibility**                          | **HIGH**   | Inventory legacy mock/reset/timer APIs and route contracts; keep compatibility adapters test-only and verify behavior through Bun-native ports. |
| **`bun.lock` regeneration**                     | **LOW**    | `bun install` regenerates. Verify no dependency version changes.                                                                              |

---

## 12. Success Criteria

- [x] `bun run start` starts the server on Bun (no `node` in the process tree)
- [x] `bun run test` runs all tests via Bun's test runner (no Jest process
      spawned)
- [x] `bun run e2e:smoke` passes locally
- [x] `bun run lint` and `bun run format:check` pass
- [x] Current Dockerfile builds and starts on Bun in CI. PR #222's Docker job
      passed after the multi-stage Bun binary change; local build and runtime
      smoke also pass.
- [x] Copied populated `rollcall.sqlite` and JSON migration fixture open and
      preserve existing namespace values without mutating the original database
- [x] A fixed Node-generated scrypt password hash verifies under Bun; the
      configured deployed hash parses and rejects a deliberately wrong
      candidate under Bun without exposing the hash.
- [x] API contract checks pass for status/body/headers, auth and CSRF policy,
      static assets, media access, upload limits, and error behavior
- [x] All existing test behaviors are covered under Bun; coverage thresholds
      are configured and demonstrably enforced
- [x] `bun.lock` reflects only dependencies whose removal gates passed
- [x] The application process runs on Bun; installed package files may still
      reside in `node_modules` as managed by Bun

---

## 13. Dependencies After Migration

| Package             | Status               | Replaced By                                                                                                                                |
| ------------------- | -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `express`           | **Retained for now** | Bun serves standalone HTTP; exported embedded routers still use Express. Decide on a compatible replacement before removal. |
| `formidable`        | **Conditional**      | Remove only if bounded disk-backed uploads are preserved                                                                                   |
| `better-sqlite3`    | **Retained for Node** | Node and embedded consumers use it; standalone Bun selects `bun:sqlite`.                                                                  |
| `axios`             | **Removed**          | App HTTP requests now use native Fetch.                                                                                                |
| `jest`              | **Removed**          | Full test suite now runs under Bun's test runner                                                                                           |
| `supertest`         | **Removed**          | Route suites now use native Fetch against ephemeral Express listeners.                                                                    |
| `sharp`             | **Kept**             | No native replacement needed                                                                                                               |
| `jsdom`             | **Kept**             | Required by `tiktokProfileScraper.js`                                                                                                      |
| `playwright`        | **Kept**             | Required by `tiktokProfileScraper.js` and `e2e-smoke.js`                                                                                   |
| `eslint`            | **Optional**         | Replace with `biome`                                                                                                                       |
| `prettier`          | **Optional**         | Replace with `biome format`                                                                                                                |
| `@arkweid/lefthook` | **Kept**             | Pre-commit hook — works with any formatters                                                                                                |
| `bun`               | **Kept (elevated)**  | Now the runtime, not just the package manager                                                                                              |

---

## 14. Notes

- Preserve observable contracts rather than assuming application logic remains
  untouched across framework and parser replacement.
- Storage users need validation if the driver changes; these modules do not
  qualify as zero-change merely because their public APIs stay the same.
- `tiktokProfileScraper.js` and especially `resilientDownloader.js` require
  per-call network behavior validation before Axios can be removed.
- `node:crypto` remains in the target runtime for existing password/session
  compatibility.
