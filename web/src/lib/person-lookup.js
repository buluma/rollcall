// @ts-nocheck
import { requestJson } from '#lib/rollcall-api.js';

// A person's name defaults to the TikTok @handle their faces trace back to,
// so matching a file's author handle against persons-names finds "the person
// this account's videos are of" without a dedicated endpoint (as legacy
// common.js's getPersonIdByHandle did). Renaming that person breaks the
// match, and callers fall back to the TikTok link. Fetched once per page load.
let byNamePromise = null;

export function personIdForHandle(handle) {
  if (!handle) return Promise.resolve(null);
  if (!byNamePromise) {
    byNamePromise = requestJson('/api/media/persons-names')
      .then((data) => {
        const byName = new Map();
        for (const person of data?.persons || []) {
          if (person.name) byName.set(person.name.toLowerCase(), person.id);
        }
        return byName;
      })
      .catch(() => {
        // Let a later card retry instead of caching the failure.
        byNamePromise = null;
        return new Map();
      });
  }
  return byNamePromise.then((byName) => byName.get(handle.toLowerCase()) || null);
}
