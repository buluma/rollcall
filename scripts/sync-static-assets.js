'use strict';
// The SvelteKit web service serves /app.css, /favicon.svg and /fonts/* in
// production, and the legacy pages still served by the indexer use the same
// files from public/. web/static is the source; this copies it over the
// public/ copies, and --check (run in CI) fails if they have drifted.
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');

function option(name, fallback) {
  const index = process.argv.indexOf(name);
  return index === -1 ? fallback : path.resolve(process.argv[index + 1]);
}

function sharedFiles(source) {
  const fontsDir = path.join(source, 'fonts');
  const fonts = fs.existsSync(fontsDir)
    ? fs
        .readdirSync(fontsDir)
        .sort()
        .map((name) => path.join('fonts', name))
    : [];
  return ['app.css', 'favicon.svg', ...fonts];
}

function sync() {
  const source = option('--source', path.join(ROOT, 'web', 'static'));
  const target = option('--target', path.join(ROOT, 'public'));
  const check = process.argv.includes('--check');
  const drifted = [];
  for (const file of sharedFiles(source)) {
    const from = path.join(source, file);
    const to = path.join(target, file);
    const expected = fs.readFileSync(from);
    if (fs.existsSync(to) && fs.readFileSync(to).equals(expected)) continue;
    drifted.push(file);
    if (!check) {
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.writeFileSync(to, expected);
    }
  }
  if (check && drifted.length) {
    throw new Error(
      `Static asset drift in ${drifted.join(', ')}: edit web/static, then run bun run assets:sync`,
    );
  }
}

try {
  sync();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
