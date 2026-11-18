'use strict';

// Integration test for scripts/sync-static-assets.js — spawns the real script,
// since its job is the CLI contract CI relies on: --check fails on drift
// without writing, and a plain run copies web/static's shared files over the
// legacy public/ copies.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SCRIPT_PATH = path.join(__dirname, '..', 'scripts', 'sync-static-assets.js');

function run(...args) {
  return spawnSync(process.execPath, [SCRIPT_PATH, ...args], { encoding: 'utf8' });
}

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

describe('scripts/sync-static-assets.js', () => {
  let source;
  let target;

  beforeEach(() => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rollcall-assets-'));
    source = path.join(root, 'static');
    target = path.join(root, 'public');
    write(path.join(source, 'app.css'), 'body { color: red; }\n');
    write(path.join(source, 'favicon.svg'), '<svg/>\n');
    write(path.join(source, 'fonts', 'Font.woff2'), 'font-bytes');
    write(path.join(target, 'app.css'), 'body { color: blue; }\n');
    write(path.join(target, 'favicon.svg'), '<svg/>\n');
  });

  test('the repository copies are in sync', () => {
    const result = run('--check');
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
  });

  test('--check reports drifted and missing files without writing', () => {
    const result = run('--check', '--source', source, '--target', target);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('app.css');
    expect(result.stderr).toContain(path.join('fonts', 'Font.woff2'));
    expect(result.stderr).not.toContain('favicon.svg');
    expect(fs.readFileSync(path.join(target, 'app.css'), 'utf8')).toBe('body { color: blue; }\n');
    expect(fs.existsSync(path.join(target, 'fonts', 'Font.woff2'))).toBe(false);
  });

  test('a plain run copies the shared files, after which --check passes', () => {
    expect(run('--source', source, '--target', target).status).toBe(0);
    expect(fs.readFileSync(path.join(target, 'app.css'), 'utf8')).toBe('body { color: red; }\n');
    expect(fs.readFileSync(path.join(target, 'fonts', 'Font.woff2'), 'utf8')).toBe('font-bytes');
    expect(run('--check', '--source', source, '--target', target).status).toBe(0);
  });
});
