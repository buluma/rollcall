#!/usr/bin/env node
'use strict';

const { hashPassword } = require('../lib/auth');

process.stdout.write('Vault password: ');
if (!process.stdin.isTTY) {
  console.error('Password input requires an interactive terminal.');
  process.exitCode = 1;
} else {
  process.stdin.setRawMode(true);
  process.stdin.resume();
  let password = '';
  process.stdin.on('data', (chunk) => {
    for (const character of chunk.toString()) {
      if (character === '\u0003') process.exit(130);
      if (character === '\r' || character === '\n') {
        process.stdin.setRawMode(false);
        process.stdin.pause();
        process.stdout.write('\n');
        if (!password) {
          console.error('Password must not be empty.');
          process.exitCode = 1;
        } else {
          console.log(hashPassword(password));
        }
        return;
      }
      if (character === '\u007f') password = password.slice(0, -1);
      else if (character >= ' ') password += character;
    }
  });
}
