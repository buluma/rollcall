// Temporary test-runner bridge for the remaining CommonJS Jest suites.
// Application code must not depend on these Jest-shaped aliases.
const path = require('node:path');
const { afterAll, jest: jestCompat, mock } = require('bun:test');

// lib/sqliteStore.js opens a real SQLite connection at *require* time
// against ROLLCALL_DATA_DIR, falling back to ./data — this repo's own live
// production data directory — when that env var isn't set yet. Most test
// files set their own disposable dir before requiring anything storage-
// backed (directly or transitively, e.g. via lib/mediaMeta.js/
// lib/faceRoutes.js/server.js), but a handful historically didn't, which let
// ordinary test runs touch real production data (confirmed via the prod
// rollcall.sqlite's own -wal file changing after a plain `bun run test`).
// This preload runs before every test file (see bunfig.toml), so it's the
// one place that can guarantee a safe default is in place before ANY
// require happens — a file's own explicit `process.env.ROLLCALL_DATA_DIR =
// ...` simply overwrites this.
if (!process.env.ROLLCALL_DATA_DIR) {
  const fs = require('node:fs');
  const os = require('node:os');
  const defaultDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rollcall-test-default-'));
  process.env.ROLLCALL_DATA_DIR = defaultDataDir;
  // --isolate re-runs this preload for every file, so each file leaves its own
  // directory behind unless it is removed here. The variable stays set so late
  // code still can't fall back to ./data. bun test never emits process 'exit'.
  afterAll(() => fs.rmSync(defaultDataDir, { recursive: true, force: true }));
}

const factories = new Map();
const testsDirectory = path.resolve(process.cwd(), 'tests');

function resolved(specifier) {
  if (!specifier.startsWith('.')) return specifier;
  return path.resolve(testsDirectory, specifier);
}

function install(specifier, factory, options) {
  const key = resolved(specifier);
  factories.set(key, { factory, options });

  // Bun keeps Node builtins native even with mock.module(). Preserve the Jest
  // test contract by patching only the requested dns.promises method.
  if (specifier === 'dns') {
    Object.assign(require('node:dns').promises, factory().promises);
    return;
  }

  mock.module(key, factory, options);
}

jestCompat.resetModules = () => {
  for (const filename of Object.keys(require.cache)) delete require.cache[filename];
  for (const [specifier, { factory, options }] of factories) {
    const value = factory();
    if (specifier === 'dns') Object.assign(require('node:dns').promises, value.promises);
    else mock.module(specifier, () => value, options);
  }
};

for (const method of ['mock', 'doMock']) {
  jestCompat[method] = (specifier, factory, options) => install(specifier, factory, options);
}

jestCompat.advanceTimersByTimeAsync = async (milliseconds) => {
  jestCompat.advanceTimersByTime(milliseconds);
  await Promise.resolve();
  await Promise.resolve();
};
