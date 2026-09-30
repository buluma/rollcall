'use strict';
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

function setup(fetchJson) {
  const dom = new JSDOM('<body></body>', { runScripts: 'outside-only' });
  dom.window.HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  dom.window.HTMLDialogElement.prototype.close = function () {
    this.open = false;
  };
  dom.window.fetchJson = fetchJson;
  dom.window.eval(
    fs.readFileSync(path.join(__dirname, '../public/merge-preview.js'), 'utf8') +
      '\nwindow.confirmPersonMerge = confirmPersonMerge;',
  );
  return dom.window;
}
const person = (name) => ({ name, faces: [{ cropUrl: '/face.jpg' }], total: 3 });
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('person merge preview', () => {
  test('shows the target and sources, then requires explicit confirmation', async () => {
    const window = setup(async (url) => person(url.includes('target') ? 'Target' : '<Source>'));
    const result = window.confirmPersonMerge(['source'], 'target');
    const dialog = window.document.querySelector('dialog');
    expect(dialog.querySelector('button:last-child').disabled).toBe(true);
    await tick();
    expect(dialog.textContent).toContain('Keep: Target');
    expect(dialog.textContent).toContain('<Source>');
    expect(dialog.querySelector('Source')).toBeNull();
    expect(dialog.textContent).toContain('2 total');
    dialog.querySelector('button:last-child').click();
    expect(await result).toBe(true);
    expect(window.document.querySelector('dialog')).toBeNull();
    window.close();
  });
  test('failed fetch cannot confirm and Escape cancels', async () => {
    const window = setup(async () => {
      throw new Error('Offline');
    });
    const result = window.confirmPersonMerge(['source'], 'target');
    await tick();
    const dialog = window.document.querySelector('dialog');
    expect(dialog.textContent).toContain('Offline');
    expect(dialog.querySelector('button:last-child').disabled).toBe(true);
    dialog.dispatchEvent(new window.Event('cancel', { cancelable: true }));
    expect(await result).toBe(false);
    window.close();
  });
});
