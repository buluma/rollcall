'use strict';
const fs = require('node:fs');
const path = require('node:path');
const prettier = require('prettier');
const root = path.join(__dirname, '..', 'public');
async function sync() {
  let drift = false;
  for (const file of ['index.html', 'person.html']) {
    const target = path.join(root, file);
    const source = fs.readFileSync(target, 'utf8');
    let updated = source;
    for (const [marker, partial] of [
      ['sidebar', 'sidebar.html'],
      ['auth', 'auth-dialog.html'],
    ]) {
      const content =
        fs
          .readFileSync(path.join(root, partial), 'utf8')
          .trimEnd()
          .split('\n')
          .map((line) => (line ? `    ${line}` : ''))
          .join('\n') + '\n';
      const pattern = new RegExp(
        `    <!-- shared-${marker}:start -->[\\s\\S]*?    <!-- shared-${marker}:end -->`,
      );
      if (!pattern.test(updated)) throw new Error(`${file}: missing ${marker} markers`);
      updated = updated.replace(
        pattern,
        `    <!-- shared-${marker}:start -->\n${content}    <!-- shared-${marker}:end -->`,
      );
    }
    updated = await prettier.format(updated, {
      ...(await prettier.resolveConfig(target)),
      filepath: target,
    });
    if (updated !== source) {
      drift = true;
      if (!process.argv.includes('--check')) fs.writeFileSync(target, updated);
    }
  }
  if (drift && process.argv.includes('--check'))
    throw new Error('Shared sidebar drift: run bun scripts/sync-sidebar.js');
}
sync().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
