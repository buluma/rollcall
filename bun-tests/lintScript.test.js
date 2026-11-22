import { describe, expect, it, mock } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import process from 'node:process';

const require = createRequire(import.meta.url);
const root = path.join(import.meta.dir, '..');

describe('scripts/lint.js', () => {
  // The re-entry is what a Bun without a built-in `bun lint` produces: the
  // command falls back to the package's own `lint` script, which runs
  // scripts/lint.js again with the marker already set.
  it('stops on re-entry with a hint instead of recursing', () => {
    const result = spawnSync(process.execPath, ['scripts/lint.js', 'lib/config.js'], {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, ROLLCALL_LINT_REENTERED: '1' },
      timeout: 10000,
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('has no built-in `bun lint`');
    expect(result.stderr).toContain('bun upgrade --canary');
  });

  it('runs the built-in once, marked so a fallback back into this script stops', () => {
    const { run, REENTRY_MARKER } = require('../scripts/lint.js');
    const spawn = mock(() => ({ status: 3 }));

    expect(run(['a.js'], { KEEP: 'yes' }, { spawn })).toBe(3);
    const [command, args, options] = spawn.mock.calls[0];
    expect(command).toBe(process.execPath);
    expect(args).toEqual(['lint', '--no-script', 'a.js']);
    expect(options.env).toEqual({ KEEP: 'yes', [REENTRY_MARKER]: '1' });
  });

  it('returns 1 when the built-in never exits normally (killed by a signal)', () => {
    const { run } = require('../scripts/lint.js');
    expect(run([], {}, { spawn: () => ({ status: null }) })).toBe(1);
  });

  it('rethrows a spawn failure instead of reporting success', () => {
    const { run } = require('../scripts/lint.js');
    const error = new Error('spawn EAGAIN');
    expect(() => run([], {}, { spawn: () => ({ error }) })).toThrow('spawn EAGAIN');
  });

  it('returns 1 with a hint on re-entry, without spawning', () => {
    const { run, REENTRY_MARKER } = require('../scripts/lint.js');
    const spawn = mock();
    const log = mock();

    expect(run([], { [REENTRY_MARKER]: '1' }, { spawn, log })).toBe(1);
    expect(spawn).not.toHaveBeenCalled();
    expect(log.mock.calls[0][0]).toContain('bun upgrade --canary');
  });

  it("drops the hook's own --no-script so it isn't passed twice", () => {
    const { lintArgs } = require('../scripts/lint.js');
    expect(lintArgs(['--no-script', 'a.js', '--fix'])).toEqual([
      'lint',
      '--no-script',
      'a.js',
      '--fix',
    ]);
  });
});
