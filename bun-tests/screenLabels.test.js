import { describe, expect, test } from 'bun:test';
import { collectScreenLabels, filesWithScreenLabel } from '../lib/screenLabels.js';

// Files named by position, newest last, each with the given on-screen text.
function library(...texts) {
  const files = texts.map((text, i) => ({ url: `/media-files/${i}.jpg`, createdAt: i, text }));
  const byUrl = new Map(files.map((file) => [file.url, file.text]));
  return { files, textFor: (url) => byUrl.get(url) || '' };
}
const times = (count, text) => Array.from({ length: count }, () => text);
const summary = ({ files, textFor }) =>
  collectScreenLabels(files, textFor).map(({ label, kind, count }) => [label, kind, count]);

describe('screen labels', () => {
  test('finds sites, handles and known apps, most files first', () => {
    const lib = library(
      ...times(5, 'Watch more at www.LakeHouse.com today'),
      ...times(4, 'follow @garden_club for more'),
      ...times(3, 'Made with CapCut'),
      'nothing to see',
      '',
    );
    expect(summary(lib)).toEqual([
      ['lakehouse.com', 'site', 5],
      ['@garden_club', 'handle', 4],
      ['CapCut', 'app', 3],
    ]);
  });

  test('a label needs three files, and a file counts once', () => {
    expect(summary(library(...times(2, '@garden_club')))).toEqual([]);
    expect(summary(library('@garden_club @garden_club @garden_club'))).toEqual([]);
  });

  test('cropped and misread sites count towards the common one', () => {
    const lib = library(
      ...times(6, 'lakehouse.com'),
      ...times(3, 'house.com'), // left edge cropped
      'lakehcuse.com', // one letter misread
      'shop.lakehouse.com',
      ...times(3, 'lighthouse.org'),
    );
    expect(summary(lib)).toEqual([
      ['lakehouse.com', 'site', 11],
      ['lighthouse.org', 'site', 3],
    ]);
    expect(filesWithScreenLabel(lib.files, lib.textFor, 'lakehouse.com').size).toBe(11);
  });

  test('short names are too alike to merge', () => {
    const lib = library(...times(4, 'oak.com'), ...times(3, 'oat.com'), ...times(3, 'ak.com'));
    expect(summary(lib).map(([label]) => label)).toEqual(['oak.com', 'ak.com', 'oat.com']);
  });

  test('an underscore read as a space still means the same handle', () => {
    const lib = library(...times(2, 'by @garden_club'), 'by @garden club', 'by @garden shed');
    expect(summary(lib)).toEqual([['@garden_club', 'handle', 3]]);
  });

  test('email addresses, handles with dots and stray @ signs are not mistaken for others', () => {
    const lib = library(
      ...times(3, 'mail me@lakehouse.com'),
      ...times(3, 'by @oak.co.za.'),
      ...times(3, 'dinner @ home'),
      ...times(3, 'see you @ 2026'),
    );
    expect(summary(lib)).toEqual([['@oak.co.za', 'handle', 3]]);
  });

  test("an app's own site counts as the app", () => {
    const lib = library(...times(2, 'youtube.com'), 'on YouTube', 'Tik Tok', ...times(2, 'TikTok'));
    expect(summary(lib)).toEqual([
      ['TikTok', 'app', 3],
      ['YouTube', 'app', 3],
    ]);
  });

  test('covers are the three newest files', () => {
    const { files, textFor } = library(...times(5, '@garden_club'));
    expect(collectScreenLabels(files, textFor)[0].covers).toEqual([
      '/media-files/4.jpg',
      '/media-files/3.jpg',
      '/media-files/2.jpg',
    ]);
  });

  test('a label is matched in any case; an unknown one matches nothing', () => {
    const { files, textFor } = library(...times(3, 'Made with CapCut'));
    expect(filesWithScreenLabel(files, textFor, 'capcut').size).toBe(3);
    expect(filesWithScreenLabel(files, textFor, 'lakehouse.com').size).toBe(0);
  });
});
