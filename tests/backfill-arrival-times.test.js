'use strict';

// Spawns the real script, like an operator running it by hand, so the
// dry-run/--apply wiring is what gets tested.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');

const execFileAsync = promisify(execFile);
const SCRIPT_PATH = path.join(__dirname, '..', 'scripts', 'backfill-arrival-times.js');

describe('scripts/backfill-arrival-times.js', () => {
  let mediaDir;
  let dataDir;

  beforeEach(() => {
    mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-arrival-media-'));
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-arrival-data-'));
    for (const [name, mtime] of [
      ['legacy.mp4', 1_757_000_000],
      ['tracked.mp4', 1_000],
    ]) {
      fs.writeFileSync(path.join(mediaDir, name), name);
      fs.utimesSync(path.join(mediaDir, name), mtime, mtime);
    }
    fs.writeFileSync(
      path.join(dataDir, 'media-meta.json'),
      JSON.stringify({
        'legacy.mp4': {
          createdAt: 1_600_000_000,
          provenance: { method: 'download', arrivedAt: null, arrivalBasis: 'unknown' },
        },
        'gone.mp4': {
          provenance: { method: 'download', arrivedAt: null, arrivalBasis: 'unknown' },
        },
        'tracked.mp4': {
          provenance: { method: 'download', arrivedAt: 1_765_000_000, arrivalBasis: 'imported' },
        },
      }),
    );
  });

  afterEach(() => {
    fs.rmSync(mediaDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  function run(args = []) {
    return execFileAsync(process.execPath, [SCRIPT_PATH, ...args], {
      env: { ...process.env, ROLLCALL_DATA_DIR: dataDir, ROLLCALL_MEDIA_DIR: mediaDir },
    });
  }

  function readMeta() {
    const { Database } = require('bun:sqlite');
    const db = new Database(path.join(dataDir, 'rollcall.sqlite'), { readonly: true });
    try {
      const row = db
        .query("SELECT value FROM json_store WHERE namespace = 'media-meta' AND key = 'default'")
        .get();
      return JSON.parse(row.value);
    } finally {
      db.close();
    }
  }

  test('dry run reports the backfill and writes nothing', async () => {
    const { stdout } = await run();
    expect(stdout).toContain('1 file(s) would get an estimated arrival time');
    expect(stdout).toContain('1 file(s) skipped: not on disk');
    expect(stdout).toContain('Dry run');
    expect(readMeta()['legacy.mp4'].provenance.arrivedAt).toBeNull();
  });

  test('--apply sets the file date as an estimated, already-reviewed arrival', async () => {
    const { stdout } = await run(['--apply']);
    expect(stdout).toContain('Updated 1 file(s)');
    const meta = readMeta();
    expect(meta['legacy.mp4'].provenance).toMatchObject({
      arrivedAt: 1_757_000_000,
      arrivalBasis: 'estimated',
    });
    expect(meta['legacy.mp4'].inboxReviewedAt).toBeGreaterThan(0);
    expect(meta['gone.mp4'].provenance.arrivedAt).toBeNull();
    expect(meta['tracked.mp4'].provenance.arrivedAt).toBe(1_765_000_000);
  });
});
