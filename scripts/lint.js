#!/usr/bin/env bun
'use strict';

// `bun lint` is built into Bun canary only (CI and the Docker image use
// canary). A Bun without it treats `bun lint` as `bun run lint`, which is
// this package's own script, which runs `bun lint` again: an unbounded
// loop that ends in posix_spawn EAGAIN. The marker below is set on the
// first pass, so a second arrival means the built-in is missing.
const { spawnSync } = require('node:child_process');

const REENTRY_MARKER = 'ROLLCALL_LINT_REENTERED';

// Lefthook calls `bun lint --no-script <files>`; on a Bun without the
// built-in that --no-script arrives here as a plain argument.
function lintArgs(argv) {
  return ['lint', '--no-script', ...argv.filter((arg) => arg !== '--no-script')];
}

// Returns the exit code; `spawn` and `log` are injectable for tests.
function run(argv, env, { spawn = spawnSync, log = console.error } = {}) {
  if (env[REENTRY_MARKER]) {
    log(
      `This Bun (${process.versions.bun}) has no built-in \`bun lint\`; it ships in canary, which CI uses.\n` +
        'Switch with `bun upgrade --canary`, or run it once with `bunx -p bun@canary bun lint --no-script`.',
    );
    return 1;
  }
  const result = spawn(process.execPath, lintArgs(argv), {
    stdio: 'inherit',
    env: { ...env, [REENTRY_MARKER]: '1' },
  });
  if (result.error) throw result.error;
  return result.status ?? 1;
}

if (require.main === module) process.exit(run(process.argv.slice(2), process.env));

module.exports = { lintArgs, run, REENTRY_MARKER };
