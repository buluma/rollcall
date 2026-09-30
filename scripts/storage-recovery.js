#!/usr/bin/env node
'use strict';

const path = require('node:path');
const { parseArgs } = require('node:util');
const recovery = require('../lib/storageRecovery');

function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      database: { type: 'string' },
      output: { type: 'string' },
      input: { type: 'string' },
      namespace: { type: 'string' },
      key: { type: 'string' },
      help: { type: 'boolean' },
    },
  });
  if (values.help) {
    console.log(`Usage: bun scripts/storage-recovery.js <command> [options]

inspect  --database <existing.sqlite>
backup   --database <existing.sqlite> --output <new.sqlite>
restore  --database <backup.sqlite> --output <new.sqlite>
export   --database <existing.sqlite> --output <new-index.json>
repair   --database <existing.sqlite> --namespace <name> --input <replacement.json> --output <new.sqlite> [--key default]

The database defaults to ROLLCALL_DATA_DIR/rollcall.sqlite (or ./data/rollcall.sqlite).
Every output must be a new file. Source databases are never modified.
Restore validates a backup and produces a candidate, without replacing the live database.`);
    return;
  }
  if (positionals.length !== 1) throw new Error('Specify exactly one command; use --help');
  const command = positionals[0];
  if (!['inspect', 'backup', 'restore', 'export', 'repair'].includes(command))
    throw new Error('Unknown command; use --help');
  const allowed =
    command === 'inspect'
      ? ['database']
      : command === 'repair'
        ? ['database', 'output', 'input', 'namespace', 'key']
        : ['database', 'output'];
  for (const option of Object.keys(values))
    if (!allowed.includes(option))
      throw new Error(`Option --${option} does not apply to ${command}`);
  if (command !== 'inspect' && !values.output) throw new Error('--output is required');
  const database =
    values.database ||
    path.join(process.env.ROLLCALL_DATA_DIR || path.join(process.cwd(), 'data'), 'rollcall.sqlite');
  let result;
  if (command === 'inspect') result = recovery.inspect(database);
  else if (command === 'backup' || command === 'restore')
    result = recovery.backup(database, values.output, command === 'restore');
  else if (command === 'export') result = recovery.exportFaceIndex(database, values.output);
  else {
    if (!values.input || !values.namespace?.trim())
      throw new Error('--input and --namespace are required');
    result = recovery.repair(
      database,
      values.input,
      values.output,
      values.namespace,
      values.key || 'default',
    );
  }
  console.log(JSON.stringify({ command, ...result }, null, 2));
  if (command === 'inspect' && !result.ok) process.exitCode = 1;
}

try {
  main();
} catch (error) {
  console.error(`Storage recovery failed: ${error.message}`);
  process.exitCode = 1;
}
