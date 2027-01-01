'use strict';

// Deletes media files with everything that belongs to them. Shared by the delete
// routes and lib/recordingCleanup.js, so that both leave the same state behind.

const logger = require('./logger');
const mediaMeta = require('./mediaMeta');
const sqliteStore = require('./sqliteStore');
const vaultStore = require('./vaultStore');

// Delete results carry the URL's still percent-encoded rel, while Vault
// records and media metadata are keyed by the decoded path the scanner
// started from. Falls back to the rel as given when it cannot be decoded.
function decodedRel(rel) {
  return (rel && vaultStore.relFromUrl(`/media-files/${rel}`)) || rel;
}

function cleanupDeletedMediaMeta(rels) {
  // Best-effort: the file and rollcall-index.json are already durably
  // deleted — there's no meaningful rollback for an already-deleted file,
  // so a media-meta.json hiccup here shouldn't turn a successful delete
  // into a reported failure.
  try {
    mediaMeta.deleteMediaMetas(rels);
    sqliteStore.watchPositions.remove(rels);
  } catch (err) {
    logger.warn(
      `[rollcallRoutes] deleting metadata for ${rels.length} file(s) failed: ${err.message}`,
    );
  }
}

/**
 * @param {string} mediaDir
 * @param {(urls: string[]) => object} [deleteMediaFiles] - faceIndexer's, for deleteFiles().
 */
function createMediaDeletion(mediaDir, deleteMediaFiles) {
  /** Puts the Vault files among these in the trash as well. Throws when one cannot be. */
  function prepareVaultDeletes(urls) {
    const prepared = [];
    try {
      const find = vaultStore.activeFinder();
      for (const url of urls) {
        const item = vaultStore.prepareDelete(mediaDir, url, find);
        if (item) prepared.push(item);
      }
      return prepared;
    } catch (err) {
      settleVaultDeletes(prepared);
      throw err;
    }
  }

  // Completes the prepared Vault deletes whose files were deleted and restores
  // the rest; with no predicate every prepared delete is aborted.
  function settleVaultDeletes(prepared, deleted = () => false) {
    vaultStore.completeDeletes(prepared.filter(deleted));
    for (const item of prepared) if (!deleted(item)) vaultStore.abortDelete(item);
  }

  /**
   * Deletes several files. `prepared` comes from prepareVaultDeletes() for the
   * same URLs; files that are not in it are gone for good. Returns the result of
   * deleteMediaFiles() plus how many files went to the Vault trash.
   */
  function deleteFiles(urls, prepared) {
    const result = deleteMediaFiles(urls);
    if (!result.ok) {
      settleVaultDeletes(prepared);
      return result;
    }
    const successful = new Set(
      result.results.filter((item) => item.ok).map((item) => decodedRel(item.rel)),
    );
    settleVaultDeletes(prepared, (item) => successful.has(item.rel));
    cleanupDeletedMediaMeta([...successful].filter(Boolean));
    const trashed = prepared.filter((item) => successful.has(item.rel)).length;
    return { ...result, ...(trashed && { trashed }) };
  }

  return { prepareVaultDeletes, settleVaultDeletes, deleteFiles };
}

module.exports = { createMediaDeletion, decodedRel, cleanupDeletedMediaMeta };
