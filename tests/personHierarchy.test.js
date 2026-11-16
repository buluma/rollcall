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
  sandbox.URL = URL;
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

const descendants = (node) => [node, ...(node.children || []).flatMap(descendants)];
const stackToggle = (card) =>
  descendants(card).find((node) => node.className === 'person-stack-toggle');
const mediaCards = (elements) =>
  elements['person-media-grid'].children.filter((node) => node.dataset.url);
async function groupedPage(files) {
  const person = {
    id: 'p1',
    name: 'Alex',
    count: 0,
    total: files.length,
    confidence: 0.7,
    tags: [],
    faces: [],
    files,
  };
  const page = setUpPersonPage(person, [{ id: 'p1', name: 'Alex' }]);
  await flush();
  await flush();
  await flush();
  return { ...page, person };
}
const photo = (name, sourceUrl, createdAt = 1735689600) => ({
  url: `/media-files/${name}.jpg`,
  type: 'image',
  sourceUrl,
  createdAt,
});

describe('person post browsing', () => {
  const source = 'https://www.tiktok.com/@alex/photo/123';
  test('expands interleaved files together and collapses again', async () => {
    const { elements } = await groupedPage([
      photo('a', source),
      photo('b', null),
      photo('c', source),
    ]);
    expect(mediaCards(elements).map((card) => card.dataset.url)).toEqual([
      '/media-files/a.jpg',
      '/media-files/b.jpg',
    ]);
    expect(elements['person-gallery-count'].textContent).toBe('3 media · 2 posts');
    stackToggle(mediaCards(elements)[0]).onclick();
    expect(mediaCards(elements).map((card) => card.dataset.url)).toEqual([
      '/media-files/a.jpg',
      '/media-files/c.jpg',
      '/media-files/b.jpg',
    ]);
    stackToggle(mediaCards(elements)[0]).onclick();
    expect(mediaCards(elements)).toHaveLength(2);
  });
  test('expanded post children remain under their representative timeline month', async () => {
    const { elements } = await groupedPage([
      photo('a', source),
      photo('b', null, 1733011200),
      photo('c', source, 1733011200),
    ]);
    elements['person-media-view'].value = 'timeline';
    elements['person-media-view'].fireEvent('change');
    stackToggle(mediaCards(elements)[0]).onclick();
    expect(
      elements['person-media-grid'].children.map((node) => node.dataset.url || node.className),
    ).toEqual([
      'media-date-header',
      '/media-files/a.jpg',
      '/media-files/c.jpg',
      'media-date-header',
      '/media-files/b.jpg',
    ]);
  });
  test('keeps stacks and grouping enabled during selection and selects every collapsed member', async () => {
    const { elements } = await groupedPage([photo('a', source), photo('b', source)]);
    elements['person-select-toggle'].fireEvent('click');
    expect(mediaCards(elements)).toHaveLength(1);
    expect(elements['person-group-posts'].disabled).toBe(false);
    const checkbox = mediaCards(elements)[0].children[0].children[0];
    expect(checkbox.getAttribute('aria-label')).toBe('Select all 2 files in this post');
    checkbox.fireEvent('change');
    expect(elements['person-bulk-count'].textContent).toBe('2 selected');
    elements['person-select-toggle'].fireEvent('click');
    expect(mediaCards(elements)).toHaveLength(1);
  });
  test('selects and deselects all filtered files including collapsed post members', async () => {
    const { elements } = await groupedPage([
      photo('a', source),
      photo('b', source),
      { url: '/media-files/c.mp4', type: 'video' },
    ]);
    const button = elements['person-select-all'];
    expect(button.hidden).toBe(true);
    elements['person-select-toggle'].fireEvent('click');
    expect(button.hidden).toBe(false);
    button.fireEvent('click');
    expect(elements['person-bulk-count'].textContent).toBe('3 selected');
    expect(button.textContent).toBe('Deselect all');
    button.fireEvent('click');
    expect(elements['person-bulk-bar'].hidden).toBe(true);
    elements['person-type-filter'].value = 'image';
    elements['person-type-filter'].fireEvent('change');
    button.fireEvent('click');
    expect(elements['person-bulk-count'].textContent).toBe('2 selected');
    expect(button.textContent).toBe('Deselect all');
    elements['person-select-toggle'].fireEvent('click');
    expect(button.hidden).toBe(true);
  });
  test('bulk delete confirmation names the files and posts hidden inside stacks', async () => {
    const { elements, sandbox } = await groupedPage([
      photo('a', source),
      photo('b', source),
      photo('c', null),
    ]);
    const confirm = jest.fn(() => false);
    sandbox.window.confirm = confirm;
    elements['person-select-toggle'].fireEvent('click');
    for (const card of mediaCards(elements)) card.children[0].children[0].fireEvent('change');
    elements['person-bulk-delete'].fireEvent('click');
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(confirm.mock.calls[0][0]).toContain('Delete 3 files from 2 posts?');
  });
  test('validates TikTok hosts and groups identical short links', async () => {
    const { elements } = await groupedPage([
      photo('a', source),
      photo('b', 'https://other.test/@alex/photo/123'),
      photo('c', 'https://tiktok.com.evil.test/@alex/photo/123'),
      photo('d', 'https://vm.tiktok.com/ABC/?x=1'),
      photo('e', 'https://vm.tiktok.com/ABC/'),
    ]);
    expect(mediaCards(elements)).toHaveLength(4);
    expect(elements['person-gallery-count'].textContent).toBe('5 media · 4 posts');
    expect(stackToggle(mediaCards(elements)[3])).toBeDefined();
  });
  test('persists the all-files preference', async () => {
    const { elements, sandbox } = await groupedPage([photo('a', source), photo('b', source)]);
    elements['person-group-posts'].checked = false;
    elements['person-group-posts'].fireEvent('change');
    expect(mediaCards(elements)).toHaveLength(2);
    expect(
      JSON.parse(sandbox.sessionStorage.getItem('rollcall-browse-context-v1')).personGroupPosts,
    ).toBe(false);
    sandbox.restorePersonBrowseState();
    sandbox.renderGrid();
    expect(mediaCards(elements)).toHaveLength(2);
  });
  test('compact cards keep clickable hashtags and accept numeric-string dates', async () => {
    const { elements } = await groupedPage([
      { ...photo('a', source, '1735689600'), description: 'Hello #hello' },
    ]);
    const nodes = descendants(mediaCards(elements)[0]);
    expect(
      nodes.some(
        (node) => node.textContent.startsWith('Photo ·') && !node.textContent.includes('Undated'),
      ),
    ).toBe(true);
    expect(nodes.some((node) => node.textContent === 'Details & tags')).toBe(true);
    const chip = nodes.find((node) => node.className === 'tag-chip');
    expect(chip.textContent).toBe('#hello');
    chip.fireEvent('click');
    await flush();
    await flush();
    expect(elements['person-tag-filter'].hidden).toBe(false);
  });
  test('prunes expanded state when a post shrinks and later regains files', async () => {
    const { elements, sandbox, person } = await groupedPage([
      photo('a', source),
      photo('b', source),
    ]);
    stackToggle(mediaCards(elements)[0]).onclick();
    person.files = [photo('a', source)];
    person.total = 1;
    await sandbox.loadPerson();
    person.files = [photo('a', source), photo('b', source)];
    person.total = 2;
    await sandbox.loadPerson();
    expect(mediaCards(elements)).toHaveLength(1);
    expect(stackToggle(mediaCards(elements)[0]).getAttribute('aria-expanded')).toBe('false');
  });
  test('preserves scroll position entering and cancelling selection', async () => {
    const { elements, sandbox } = await groupedPage([photo('a', source), photo('b', source)]);
    const positions = [];
    sandbox.window.scrollY = 450;
    sandbox.window.scrollTo = (options) => positions.push(options.top);
    elements['person-select-toggle'].fireEvent('click');
    elements['person-select-toggle'].fireEvent('click');
    expect(positions).toEqual([450, 450]);
  });
  test('hides face similarity explanation without face detections', async () => {
    const { elements } = await groupedPage([]);
    expect(elements['person-confidence-help'].hidden).toBe(true);
  });
});
