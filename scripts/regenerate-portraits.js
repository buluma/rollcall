#!/usr/bin/env bun
'use strict';

const { regenerate } = require('../lib/portraitRefresh');

async function main(args) {
  const { values } = require('node:util').parseArgs({
    args,
    options: { apply: { type: 'boolean' }, person: { type: 'string' } },
  });
  const result = await regenerate({ apply: values.apply, personId: values.person });
  console.log(values.apply ? 'Applied' : 'Dry run', result);
  if (result.failed) process.exitCode = 1;
}

if (require.main === module)
  main(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
module.exports = { regenerate };
