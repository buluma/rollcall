'use strict';
const fs = require('node:fs');
const sqliteStore = require('./sqliteStore');
const faceSidecar = require('./faceSidecarClient');

async function getServerHealth(mediaDirectory) {
  const checks = { server: true };
  if (mediaDirectory) {
    try {
      fs.accessSync(mediaDirectory, fs.constants.R_OK);
      checks.mediaDir = true;
    } catch {
      checks.mediaDir = false;
    }
    checks.storage = sqliteStore.isHealthy();
    const sidecar = await faceSidecar
      .health()
      .catch((error) => ({ ok: false, error: error.message }));
    checks.sidecar = sidecar.ok === true;
    if (!checks.sidecar && sidecar.error) checks.sidecarError = sidecar.error;
  }
  return {
    ok: checks.mediaDir !== false && checks.storage !== false && checks.sidecar !== false,
    checks,
  };
}
module.exports = { getServerHealth };
