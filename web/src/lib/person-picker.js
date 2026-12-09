// Matching for the person pickers ("Merge into…", "Move to…"). Kept free of
// Svelte imports so the root test suite can load it.

/** @typedef {{id: string, name?: string, faceUrl?: string | null, count?: number, confidence?: number}} PickerPerson */

const MATCH_LIMIT = 8;

/** @param {PickerPerson} person */
export function personLabel(person) {
  return person.name || person.id;
}

/** @param {string} text */
function normalize(text) {
  return text.trim().toLowerCase().replace(/^@/, '');
}

/**
 * The people whose name contains the query: an exact name first, then names
 * that start with it, then the rest, with more faces first within each group.
 * @param {PickerPerson[]} people
 * @param {string} query
 * @param {{excludeId?: string, limit?: number}} [options]
 * @returns {PickerPerson[]}
 */
export function matchPeople(people, query, { excludeId, limit = MATCH_LIMIT } = {}) {
  const needle = normalize(query);
  if (!needle) return [];
  const ranked = [];
  for (const person of people) {
    if (person.id === excludeId) continue;
    const name = normalize(personLabel(person));
    const at = name.indexOf(needle);
    if (at < 0) continue;
    ranked.push({ person, rank: name === needle ? 0 : at === 0 ? 1 : 2 });
  }
  ranked.sort((a, b) => a.rank - b.rank || (b.person.count || 0) - (a.person.count || 0));
  return ranked.slice(0, limit).map(({ person }) => person);
}

/**
 * The one person whose name is exactly the typed text, or null when none or
 * several are, so a typed name is never guessed into the wrong person.
 * @param {PickerPerson[]} people
 * @param {string} text
 * @param {{excludeId?: string}} [options]
 * @returns {PickerPerson | null}
 */
export function exactPerson(people, text, { excludeId } = {}) {
  const needle = text.trim().toLowerCase();
  if (!needle) return null;
  const found = people.filter(
    (person) => person.id !== excludeId && personLabel(person).toLowerCase() === needle,
  );
  return found.length === 1 ? found[0] : null;
}
