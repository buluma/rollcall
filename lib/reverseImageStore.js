'use strict';

const crypto = require('crypto');
const sqliteStore = require('./sqliteStore');

const NAMESPACE = 'reverse-image-index';

function recordKey(sourceUrl) {
  return crypto.createHash('sha256').update(sourceUrl).digest('hex');
}

// Store one record per source, allowing an authorization to be withdrawn
// without rewriting the rest of the index. Callers must prepare a complete
// fingerprint before replacing an existing record.
function createReverseImageStore(store = sqliteStore) {
  function put(record) {
    if (record?.authorized !== true || typeof record.sourceUrl !== 'string')
      throw new Error('An authorized source record is required');
    if (!/^[a-f0-9]{64}$/i.test(record.sha256 || '') || !/^[a-f0-9]{16}$/i.test(record.dhash || ''))
      throw new Error('A complete image fingerprint is required');
    const key = recordKey(record.sourceUrl);
    store.set(NAMESPACE, record, key);
    return key;
  }

  function remove(sourceUrl) {
    store.remove(NAMESPACE, recordKey(sourceUrl));
  }

  function list() {
    return store.listAll(NAMESPACE).filter((record) => record?.authorized === true);
  }

  return { put, remove, list };
}

module.exports = { createReverseImageStore };
