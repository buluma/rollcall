/* global Bun, process */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT_DIR = path.join(import.meta.dir, '..');
let tempDir;

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rollcall-cleanup-test-'));
});

afterEach(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test('the default data directory is removed after each test file', () => {
  const files = ['first', 'second'].map((name) => {
    const file = path.join(tempDir, `${name}.test.js`);
    fs.writeFileSync(
      file,
      `const { test, expect } = require('bun:test');
const fs = require('node:fs');
require(${JSON.stringify(path.join(ROOT_DIR, 'lib', 'sqliteStore.js'))});
test('uses the default data directory', () => {
  expect(process.env.ROLLCALL_DATA_DIR).toContain('rollcall-test-default-');
  expect(fs.readdirSync(process.env.ROLLCALL_DATA_DIR)).toContain('rollcall.sqlite');
});
`,
    );
    return file;
  });
  const childTemp = path.join(tempDir, 'tmp');
  fs.mkdirSync(childTemp);
  // This process's own preload already set ROLLCALL_DATA_DIR; the child must pick its own.
  const env = { ...process.env, TMPDIR: childTemp };
  delete env.ROLLCALL_DATA_DIR;

  const child = Bun.spawnSync([process.execPath, 'test', '--isolate', ...files], {
    cwd: ROOT_DIR,
    env,
  });

  const output = child.stderr.toString();
  expect(output).toContain('2 pass');
  expect(child.exitCode).toBe(0);
  expect(fs.readdirSync(childTemp).filter((name) => name.startsWith('rollcall-'))).toEqual([]);
});
