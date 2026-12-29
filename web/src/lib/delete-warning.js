/**
 * What deleting these files means, for the question asked before it: files in
 * the Vault go to its trash, everything else is gone for good. Files the page
 * knows nothing about count as gone for good.
 * @param {({vaultId?: string} | undefined)[]} files
 */
export function deleteWarning(files) {
  const kept = files.filter((file) => file?.vaultId).length;
  const gone = files.length - kept;
  if (!kept)
    return `This removes ${gone === 1 ? 'the file' : 'them'} from disk and cannot be undone.`;
  if (!gone) return `${kept === 1 ? 'It goes' : 'They go'} to the Vault trash and can be restored.`;
  return `${kept} from the Vault ${kept === 1 ? 'goes' : 'go'} to its trash and can be restored. The other ${gone} ${gone === 1 ? 'is' : 'are'} removed from disk, which cannot be undone.`;
}
