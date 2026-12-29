import { expect, test } from 'bun:test';
import { deleteWarning } from '../web/src/lib/delete-warning.js';

test('says which files can be restored and which are gone for good', () => {
  const vault = { vaultId: 'v1' };
  const library = {};
  expect(deleteWarning([library])).toBe('This removes the file from disk and cannot be undone.');
  expect(deleteWarning([undefined, library])).toBe(
    'This removes them from disk and cannot be undone.',
  );
  expect(deleteWarning([vault])).toBe('It goes to the Vault trash and can be restored.');
  expect(deleteWarning([vault, vault])).toBe('They go to the Vault trash and can be restored.');
  expect(deleteWarning([vault, library])).toBe(
    '1 from the Vault goes to its trash and can be restored. The other 1 is removed from disk, which cannot be undone.',
  );
  expect(deleteWarning([vault, vault, library, undefined])).toBe(
    '2 from the Vault go to its trash and can be restored. The other 2 are removed from disk, which cannot be undone.',
  );
});
