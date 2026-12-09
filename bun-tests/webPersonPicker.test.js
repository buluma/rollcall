import { describe, expect, test } from 'bun:test';
import { exactPerson, matchPeople, personLabel } from '../web/src/lib/person-picker.js';

const people = [
  { id: 'p1', name: '@alice', count: 3 },
  { id: 'p2', name: '@malice_fan', count: 40 },
  { id: 'p3', name: '@alice_alt', count: 9 },
  { id: 'p4', name: 'Bob', count: 1 },
  { id: 'p5', count: 2 },
];

// Shared by every "Merge into…" and "Move to…" person picker.
describe('person-picker', () => {
  test('ranks an exact name, then name starts, then any match, ignoring @ and case', () => {
    expect(matchPeople(people, 'ALICE').map(({ id }) => id)).toEqual(['p1', 'p3', 'p2']);
    expect(matchPeople(people, '@ali').map(({ id }) => id)).toEqual(['p3', 'p1', 'p2']);
  });

  test('ranks people with more faces first within each group', () => {
    expect(matchPeople(people, 'ali').map(({ id }) => id)).toEqual(['p3', 'p1', 'p2']);
  });

  test('falls back to the id for a person without a name', () => {
    expect(matchPeople(people, 'p5').map(({ id }) => id)).toEqual(['p5']);
    expect(personLabel(people[4])).toBe('p5');
  });

  test('leaves out the excluded person and caps the list', () => {
    expect(matchPeople(people, 'ali', { excludeId: 'p3' }).map(({ id }) => id)).toEqual([
      'p1',
      'p2',
    ]);
    expect(matchPeople(people, 'a', { limit: 2 })).toHaveLength(2);
  });

  test('returns nothing for a blank query', () => {
    expect(matchPeople(people, '   ')).toEqual([]);
  });

  test('exactPerson resolves typed text only when exactly one person has that name', () => {
    expect(exactPerson(people, ' bob ')?.id).toBe('p4');
    expect(exactPerson(people, 'bo')).toBeNull();
    expect(exactPerson([...people, { id: 'p6', name: 'Bob' }], 'Bob')).toBeNull();
    expect(exactPerson(people, 'Bob', { excludeId: 'p4' })).toBeNull();
  });
});
