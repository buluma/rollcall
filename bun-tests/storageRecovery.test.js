import { test, expect } from 'bun:test';
import { Database } from 'bun:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const recovery = require('../lib/storageRecovery');
const snapshot = {
  version: 2,
  model: 'test',
  dim: 2,
  faces: [{ id: 'f1', embedding: [1, 0], personId: 'p1' }],
  persons: [{ id: 'p1', centroid: [1, 0] }],
  favorites: [],
  favoritePersons: [],
  savedCollections: [],
};
function fixture(run) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rollcall-recovery-'));
  const source = path.join(directory, 'source.sqlite');
  const db = new Database(source);
  db.exec(
    'CREATE TABLE json_store (namespace TEXT, key TEXT, value TEXT, updated_at INTEGER, PRIMARY KEY(namespace,key))',
  );
  db.prepare('INSERT INTO json_store VALUES (?,?,?,?)').run(
    'face-index',
    'default',
    JSON.stringify(snapshot),
    1,
  );
  db.close();
  try {
    run({ directory, source });
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

test('recovery exports both legacy and normalized indexes without replacing files', () =>
  fixture(({ directory, source }) => {
    const legacy = path.join(directory, 'legacy.json');
    recovery.exportFaceIndex(source, legacy);
    expect(JSON.parse(fs.readFileSync(legacy, 'utf8'))).toEqual(snapshot);
    expect(() => recovery.exportFaceIndex(source, legacy)).toThrow();
    const db = new Database(source);
    require('../lib/faceIndexStore').createFaceIndexStore(db).write(snapshot);
    db.close();
    const normalized = path.join(directory, 'normalized.json');
    recovery.exportFaceIndex(source, normalized);
    expect(JSON.parse(fs.readFileSync(normalized, 'utf8'))).toEqual(snapshot);
    expect(recovery.inspect(source).ok).toBe(true);
  }));

test('recovery repairs a corrupt namespace into a validated copy and preserves source bytes', () =>
  fixture(({ directory, source }) => {
    const db = new Database(source);
    db.prepare('INSERT INTO json_store VALUES (?,?,?,?)').run('vault', 'default', '{broken', 1);
    db.close();
    const before = fs.readFileSync(source);
    expect(recovery.inspect(source).ok).toBe(false);
    const input = path.join(directory, 'replacement.json');
    fs.writeFileSync(input, JSON.stringify({ version: 1, items: {} }));
    const output = path.join(directory, 'repaired.sqlite');
    expect(recovery.repair(source, input, output, 'vault').ok).toBe(true);
    expect(fs.readFileSync(source)).toEqual(before);
    expect(() => recovery.backup(source, path.join(directory, 'healthy.sqlite'), true)).toThrow();
    const faceInput = path.join(directory, 'faces.json');
    fs.writeFileSync(faceInput, JSON.stringify(snapshot));
    expect(
      recovery.repair(output, faceInput, path.join(directory, 'faces.sqlite'), 'face-index').ok,
    ).toBe(true);
  }));

test('recovery refuses invalid replacements and removes a candidate with remaining errors', () =>
  fixture(({ directory, source }) => {
    const input = path.join(directory, 'replacement.json');
    const output = path.join(directory, 'candidate.sqlite');
    fs.writeFileSync(input, '{broken');
    expect(() => recovery.repair(source, input, output, 'vault')).toThrow(
      'Cannot read replacement',
    );
    fs.writeFileSync(input, JSON.stringify({ version: 1 }));
    expect(() => recovery.repair(source, input, output, 'face-index')).toThrow(
      'Replacement is invalid',
    );
    const db = new Database(source);
    db.prepare('INSERT INTO json_store VALUES (?,?,?,?)').run('vault', 'default', '{broken', 1);
    db.close();
    fs.writeFileSync(input, '{}');
    expect(() => recovery.repair(source, input, output, 'media-meta')).toThrow(
      'Candidate still has active errors',
    );
    expect(fs.existsSync(output)).toBe(false);
  }));
