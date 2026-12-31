import { describe, expect, test } from 'bun:test';
import { appendPage } from '../web/src/lib/media-pages.js';

const file = (name) => ({ url: `/media-files/${name}.jpg` });

describe('appendPage', () => {
  test('adds the next page after the files already shown', () => {
    const shown = [file('a'), file('b')];
    expect(appendPage(shown, [file('c')])).toEqual([file('a'), file('b'), file('c')]);
    expect(shown).toHaveLength(2);
  });

  test('skips a file that a new arrival pushed onto the next page', () => {
    expect(appendPage([file('a'), file('b')], [file('b'), file('c')])).toEqual([
      file('a'),
      file('b'),
      file('c'),
    ]);
  });
});
