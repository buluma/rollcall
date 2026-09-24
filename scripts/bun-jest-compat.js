// Temporary test-runner bridge for the remaining CommonJS Jest suites.
// Application code must not depend on these Jest-shaped aliases.
const path = require('node:path');
const { jest: jestCompat, mock } = require('bun:test');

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
