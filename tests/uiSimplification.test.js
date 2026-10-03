const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { JSDOM } = require('jsdom');
const { buildDomSandbox, loadScripts } = require('./helpers/browserStub');
const flush = () => new Promise((resolve) => setImmediate(resolve));
function page() {
  const result = buildDomSandbox('index.html', {
    fetch: async (url) => ({
      ok: true,
      status: 200,
      json: async () =>
        url === '/api/media/persons'
          ? { persons: [], total: 0 }
          : { files: [], persons: [], tags: [], favorites: [], suggestions: [], total: 0 },
    }),
  });
  loadScripts(
    result.sandbox,
    'common.js',
    'lightbox.js',
    'app.js',
    'photos-tab.js',
    'overview-tab.js',
  );
  return result;
}

describe('simplified workspaces', () => {
  test('search and date misses offer filter recovery without claiming an empty library', async () => {
    const { sandbox, elements } = page();
    await flush();
    vm.runInContext(
      "photoSearchTerm = 'beach'; mediaDateFilterSelect.value = 'week'; renderMedia();",
      sandbox,
    );
    expect(elements['media-empty-state'].textContent).toContain('No matching media');
    expect(elements['library-clear-filters'].hidden).toBe(false);
    elements['library-clear-filters'].fireEvent('click');
    await flush();
    expect(elements['photo-search'].value).toBe('');
    expect(elements['media-date-filter'].value).toBe('');
    expect(elements['library-clear-filters'].hidden).toBe(true);
  });

  test('clearing filters preserves Vault scope', async () => {
    const { sandbox, elements } = page();
    await flush();
    vm.runInContext(
      "activeTab = 'vault'; mediaVaultFilter = 'vaulted'; mediaTagFilter = 'tag'; renderMedia();",
      sandbox,
    );
    elements['library-clear-filters'].fireEvent('click');
    await flush();
    expect(vm.runInContext('mediaVaultFilter', sandbox)).toBe('vaulted');
    expect(elements['media-empty-state'].textContent).toContain('Your vault is empty');
  });

  test('legacy Unknown routes reach the consolidated review and matches have their own empty state', async () => {
    const { sandbox, elements } = page();
    await flush();
    await sandbox.switchTab('unknown');
    expect(vm.runInContext('activeTab', sandbox)).toBe('review');
    expect(elements['review-workspace'].hidden).toBe(false);
    await sandbox.window.setReviewQueue('matches');
    expect(elements['tab-review'].dataset.queue).toBe('matches');
    expect(elements['review-empty-state'].textContent).toContain('No possible matches');
    expect(sandbox.readBrowseContext().reviewQueue).toBe('matches');
  });

  test('upload is first and recovery lives inside gated Vault content', () => {
    const document = new JSDOM(
      fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8'),
    ).window.document;
    const dialog = document.getElementById('add-media-dialog');
    expect(
      dialog
        .querySelector('.add-media-section')
        .contains(document.getElementById('media-upload-input')),
    ).toBe(true);
    expect(dialog.querySelector('#vault-trash-toggle')).toBeNull();
    expect(
      document.getElementById('vault-trash-toggle').closest('#media-library-content'),
    ).not.toBeNull();
    expect(document.getElementById('download-url').closest('details').open).toBe(false);
  });
});
