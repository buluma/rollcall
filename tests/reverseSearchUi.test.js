'use strict';

const { describe, test, expect } = require('bun:test');
const { JSDOM } = require('jsdom');
const fs = require('fs');
const path = require('path');

describe('reverse image search interface', () => {
  test('searches a library photo and clears results when the Vault locks', async () => {
    const html = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');
    const script = fs.readFileSync(path.join(__dirname, '../public/reverse-search.js'), 'utf8');
    const dom = new JSDOM(html, { url: 'https://rollcall.example/', runScripts: 'outside-only' });
    dom.window.getStoredToken = () => 'test-token';
    let opened = null;
    dom.window.switchTab = async (tab) => {
      opened = tab;
    };
    dom.window.fetch = async (url, options) => {
      expect(url).toBe('/media-files/vault.png');
      expect(options.headers['X-Indexer-Token']).toBe('test-token');
      return { ok: true, blob: async () => new dom.window.Blob(['image']) };
    };
    dom.window.fetchJson = async () => ({
      matches: [{ sourceUrl: '/media-files/vault.png', evidence: [{ kind: 'exact', score: 1 }] }],
    });
    dom.window.eval(script);
    await dom.window.searchLibraryImage({ url: '/media-files/vault.png', type: 'image' });
    expect(opened).toBe('duplicates');
    expect(dom.window.document.querySelector('#reverse-results a').pathname).toBe(
      '/media-files/vault.png',
    );
    dom.window.dispatchEvent(new dom.window.Event('rollcall-vault-locked'));
    expect(dom.window.document.getElementById('reverse-results').textContent).toBe('');
    dom.window.close();
  });
  test('renders evidence safely and revokes an indexed source', async () => {
    const html = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');
    const script = fs.readFileSync(path.join(__dirname, '../public/reverse-search.js'), 'utf8');
    const dom = new JSDOM(html, { url: 'https://rollcall.example/', runScripts: 'outside-only' });
    const calls = [];
    dom.window.fetchJson = async (url, options) => {
      calls.push({ url, options });
      if (url.endsWith('/sources'))
        return {
          sources: [{ sourceUrl: 'https://example.com/post', context: { caption: 'Source' } }],
        };
      if (url.endsWith('/revoke')) return { removed: true };
      return {
        matches: [
          {
            sourceUrl: 'https://example.com/post',
            context: { caption: '<b>untrusted</b>' },
            evidence: [{ kind: 'face', score: 0.8 }],
          },
        ],
      };
    };
    dom.window.eval(script);
    const document = dom.window.document;
    const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
    document
      .getElementById('reverse-query-form')
      .dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
    await tick();
    expect(document.getElementById('reverse-results').textContent).toContain(
      'Possible face match: 80%',
    );
    expect(document.getElementById('reverse-results').querySelector('b')).toBeNull();
    const panel = document.getElementById('reverse-sources-panel');
    panel.open = true;
    await tick();
    document.querySelector('#reverse-sources button').click();
    await tick();
    expect(calls.some((call) => call.url.endsWith('/revoke'))).toBe(true);
    expect(document.getElementById('reverse-results').textContent).toBe('');
    dom.window.close();
  });
});
