'use strict';

// Old bookmarks to the retired legacy pages (/index.html, /person.html) must
// land on the matching SvelteKit route (web/src/lib/legacy-redirects.js,
// used by web/src/hooks.server.js).

const path = require('path');

const MODULE_PATH = path.join(__dirname, '..', 'web', 'src', 'lib', 'legacy-redirects.js');

describe('web legacy page redirects', () => {
  let legacyPageRedirect;

  beforeAll(async () => {
    ({ legacyPageRedirect } = await import(MODULE_PATH));
  });

  const target = (href) => legacyPageRedirect(new URL(href, 'http://rollcall.test'));

  test('index.html keeps its query for the root tab redirects', () => {
    expect(target('/index.html')).toBe('/');
    expect(target('/index.html?tab=photos&addMedia=1')).toBe('/?tab=photos&addMedia=1');
  });

  test('person.html becomes the person route', () => {
    expect(target('/person.html?id=p1')).toBe('/person/p1');
    expect(target('/person.html?id=a%2Fb&tag=x')).toBe('/person/a%2Fb?tag=x');
  });

  test('person.html without an id goes to People', () => {
    expect(target('/person.html')).toBe('/');
    expect(target('/person.html?id=')).toBe('/');
  });

  test('other paths are left alone', () => {
    expect(target('/')).toBeNull();
    expect(target('/person/p1')).toBeNull();
    expect(target('/library?tab=x')).toBeNull();
  });
});
