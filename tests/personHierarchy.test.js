'use strict';

// Covers the P1 person-detail hierarchy changes from plans/ui-ux-polish.md
// §5: the "Review N detected faces" copy, the tag list's tighter
// show-more threshold, and the "Merge into…" input staying visible but
// explained (not silently hidden) when there's nobody to merge into.

const { buildDomSandbox, loadScripts } = require('./helpers/browserStub');
const fs = require('fs');
const path = require('path');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const flush = () => new Promise((resolve) => setImmediate(resolve));

function fetchFor(person, personNames) {
  return (url) => {
    let body = {};
    if (url.startsWith('/api/media/persons/p1?')) body = person;
    else if (url === '/api/media/persons-names') body = { persons: personNames };
    else if (url === '/api/media/favorites') body = { favorites: [] };
    return Promise.resolve({ ok: true, status: 200, json: async () => body });
  };
}

function setUpPersonPage(person, personNames) {
  const { sandbox, elements } = buildDomSandbox('person.html', {
    window: { location: { search: '?id=p1' } },
    fetch: fetchFor(person, personNames),
  });
  loadScripts(sandbox, 'common.js', 'lightbox.js', 'person.js');
  return { sandbox, elements };
}

describe('person detail hierarchy (P1)', () => {
  test('faces toggle reads "detected faces"', async () => {
    const person = {
      id: 'p1',
      name: 'Alex',
      count: 2,
      total: 1,
      confidence: 0.7,
      tags: [],
      faces: [{ id: 'f1' }, { id: 'f2' }],
      files: [],
    };
    const { elements } = setUpPersonPage(person, [{ id: 'p1', name: 'Alex' }]);
    await flush();
    await flush();

    expect(elements['person-faces-toggle'].textContent).toBe('Review 2 detected faces');
  });

  test('tag list collapses past four tags with a "Show all" toggle', async () => {
    const tags = Array.from({ length: 15 }, (_, i) => ({ tag: `#t${i}`, count: 15 - i }));
    const person = {
      id: 'p1',
      name: 'Alex',
      count: 1,
      total: 1,
      confidence: 0.7,
      tags,
      faces: [],
      files: [],
    };
    const { elements } = setUpPersonPage(person, [{ id: 'p1', name: 'Alex' }]);
    await flush();
    await flush();

    const chips = elements['person-tag-list'].children.filter((el) => el.className === 'tag-chip');
    expect(chips).toHaveLength(4);
    const toggle = elements['person-tag-list'].children.find(
      (el) => el.className === 'tag-list-toggle',
    );
    expect(toggle.textContent).toBe('Show all 15 tags');
  });

  test('merge input stays visible but disabled with a reason when no one else exists', async () => {
    const person = {
      id: 'p1',
      name: 'Alex',
      count: 1,
      total: 1,
      confidence: 0.7,
      tags: [],
      faces: [],
      files: [],
    };
    const { elements } = setUpPersonPage(person, [{ id: 'p1', name: 'Alex' }]);
    await flush();
    await flush();

    const mergeInput = elements['person-merge-input'];
    expect(mergeInput.hidden).toBe(false);
    expect(mergeInput.disabled).toBe(true);
    expect(mergeInput.title).toMatch(/no other people/i);
  });

  test('merge input enables once another person exists', async () => {
    const person = {
      id: 'p1',
      name: 'Alex',
      count: 1,
      total: 1,
      confidence: 0.7,
      tags: [],
      faces: [],
      files: [],
    };
    const { elements } = setUpPersonPage(person, [
      { id: 'p1', name: 'Alex' },
      { id: 'p2', name: 'Sam' },
    ]);
    await flush();
    await flush();

    const mergeInput = elements['person-merge-input'];
    expect(mergeInput.disabled).toBe(false);
  });

  test('download-profile action describes what it downloads', () => {
    const html = fs.readFileSync(path.join(PUBLIC_DIR, 'person.html'), 'utf8');
    expect(html).toContain('Download profile media');
    expect(html).not.toContain('>Download Profile<');
  });

  test('type filtering removes selected files that become hidden', async () => {
    const person = {
      id: 'p1',
      name: 'Alex',
      count: 2,
      total: 2,
      confidence: 0.7,
      tags: [],
      faces: [],
      files: [
        { url: '/media-files/a.jpg', type: 'image' },
        { url: '/media-files/b.mp4', type: 'video' },
      ],
    };
    const { elements } = setUpPersonPage(person, [{ id: 'p1', name: 'Alex' }]);
    await flush();
    await flush();
    await flush();

    elements['person-select-toggle'].fireEvent('click');
    for (const card of elements['person-media-grid'].children) {
      card.children[0].children[0].fireEvent('change');
    }
    expect(elements['person-bulk-count'].textContent).toBe('2 selected');

    elements['person-type-filter'].value = 'image';
    elements['person-type-filter'].fireEvent('change');
    expect(elements['person-media-grid'].children).toHaveLength(1);
    expect(elements['person-bulk-count'].textContent).toBe('1 selected');
  });

  test('uses the grid layout by default without timeline month headings', async () => {
    const person = {
      id: 'p1',
      name: 'Alex',
      count: 2,
      total: 2,
      confidence: 0.7,
      tags: [],
      faces: [],
      files: [
        { url: '/media-files/a.jpg', type: 'image', createdAt: 1735689600 },
        { url: '/media-files/b.jpg', type: 'image', createdAt: 1733011200 },
      ],
    };
    const { elements } = setUpPersonPage(person, [{ id: 'p1', name: 'Alex' }]);
    await flush();
    await flush();
    await flush();

    const children = elements['person-media-grid'].children;
    expect(children).toHaveLength(2);
    expect(children[0].className).not.toBe('media-date-header');
    expect(children[1].className).not.toBe('media-date-header');
  });
});
