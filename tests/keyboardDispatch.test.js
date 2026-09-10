'use strict';

// public/lightbox.js and public/command-palette.js wire their whole
// keyboard story straight onto `document` at script-load time (there's no
// exported handler to call directly — see tests/helpers/browserStub.js's
// document.fireEvent, added for exactly this) rather than through any
// globals a test could call instead. Covers:
//
// - lightbox.js's onKeydown dispatch table: Escape closes, arrow keys
//   navigate (updating the counter), 'i' toggles the metadata panel, 'd'
//   only deletes when the caller opted in via options.delete.
// - command-palette.js's onGlobalKeydown: Cmd/Ctrl+K opens when closed and
//   closes when open, Escape closes when open and no-ops when already
//   closed.

const { buildDomSandbox, loadScripts } = require('./helpers/browserStub');

const flush = () => new Promise((resolve) => setImmediate(resolve));

// Both lightbox.js and command-palette.js build their dialog root lazily
// on first open and append it straight to document.body rather than a
// known id from the real HTML — found here the same way a real
// querySelector('.some-class') would.
function findByClassName(container, className) {
    return container.children.find((c) => c.className === className);
}

describe('lightbox.js keyboard dispatch', () => {
    function setUp() {
        const { sandbox } = buildDomSandbox('index.html', {});
        loadScripts(sandbox, 'common.js', 'lightbox.js');
        return sandbox;
    }

    // A fresh array per test — openLightbox() keeps this exact reference
    // as its own `list` (no defensive copy) and deleteCurrentFile()
    // splices it in place, so sharing one array across tests would leak
    // a mutation from one test into the next.
    const makeFiles = () => [
        { url: '/media/a.jpg', type: 'image' },
        { url: '/media/b.jpg', type: 'image' },
    ];

    it('Escape closes the lightbox', () => {
        const sandbox = setUp();
        sandbox.window.openLightbox(makeFiles(), 0);
        const root = findByClassName(sandbox.document.body, 'lightbox');
        expect(root.hidden).toBe(false);

        sandbox.document.fireEvent('keydown', { key: 'Escape' });

        expect(root.hidden).toBe(true);
    });

    it('ArrowRight/ArrowLeft navigate, updating the counter', () => {
        const sandbox = setUp();
        sandbox.window.openLightbox(makeFiles(), 0);
        const root = findByClassName(sandbox.document.body, 'lightbox');
        const counterEl = findByClassName(root, 'lightbox-counter');
        expect(counterEl.textContent).toBe('1 / 2');

        sandbox.document.fireEvent('keydown', { key: 'ArrowRight' });
        expect(counterEl.textContent).toBe('2 / 2');

        sandbox.document.fireEvent('keydown', { key: 'ArrowLeft' });
        expect(counterEl.textContent).toBe('1 / 2');

        // At the first file already — ArrowLeft again must not wrap/underflow.
        sandbox.document.fireEvent('keydown', { key: 'ArrowLeft' });
        expect(counterEl.textContent).toBe('1 / 2');
    });

    it('i toggles the metadata panel open and closed', () => {
        const sandbox = setUp();
        sandbox.window.openLightbox(makeFiles(), 0);
        const root = findByClassName(sandbox.document.body, 'lightbox');
        const metaPanel = findByClassName(root, 'lightbox-meta');
        expect(metaPanel.hidden).toBe(true);

        sandbox.document.fireEvent('keydown', { key: 'i' });
        expect(metaPanel.hidden).toBe(false);

        sandbox.document.fireEvent('keydown', { key: 'i' });
        expect(metaPanel.hidden).toBe(true);
    });

    it('d deletes the current file only when the caller passed options.delete', async () => {
        const sandbox = setUp();
        const onDelete = jest.fn().mockResolvedValue(true);
        sandbox.window.openLightbox(makeFiles(), 0, { delete: { onDelete } });

        sandbox.document.fireEvent('keydown', { key: 'd' });
        await flush();

        expect(onDelete).toHaveBeenCalledWith('/media/a.jpg');
        // Deleted file spliced out, one file left, still on the same slot.
        const root = findByClassName(sandbox.document.body, 'lightbox');
        expect(findByClassName(root, 'lightbox-counter').hidden).toBe(true); // list.length <= 1
    });

    it('d does nothing when the caller did not pass options.delete', async () => {
        const sandbox = setUp();
        sandbox.window.openLightbox(makeFiles(), 0); // no delete option

        sandbox.document.fireEvent('keydown', { key: 'd' });
        await flush();

        const root = findByClassName(sandbox.document.body, 'lightbox');
        expect(root.hidden).toBe(false); // untouched, no throw
        expect(findByClassName(root, 'lightbox-counter').textContent).toBe('1 / 2');
    });
});

describe('command-palette.js keyboard dispatch', () => {
    function setUp() {
        const { sandbox } = buildDomSandbox('index.html', {});
        loadScripts(sandbox, 'common.js', 'command-palette.js');
        return sandbox;
    }

    function getRoot(sandbox) {
        return findByClassName(sandbox.document.body, 'command-palette');
    }

    it('Ctrl+K opens the palette when closed', () => {
        const sandbox = setUp();
        expect(getRoot(sandbox)).toBeUndefined(); // not built yet — lazy like lightbox's root

        sandbox.document.fireEvent('keydown', { key: 'k', ctrlKey: true });

        expect(getRoot(sandbox).hidden).toBe(false);
    });

    it('Ctrl+K closes the palette again when it is already open', () => {
        const sandbox = setUp();
        sandbox.document.fireEvent('keydown', { key: 'k', ctrlKey: true });
        expect(getRoot(sandbox).hidden).toBe(false);

        sandbox.document.fireEvent('keydown', { key: 'k', ctrlKey: true });

        expect(getRoot(sandbox).hidden).toBe(true);
    });

    it('Escape closes the palette when open, and no-ops when it is already closed', () => {
        const sandbox = setUp();
        sandbox.document.fireEvent('keydown', { key: 'k', ctrlKey: true });
        expect(getRoot(sandbox).hidden).toBe(false);

        sandbox.document.fireEvent('keydown', { key: 'Escape' });
        expect(getRoot(sandbox).hidden).toBe(true);

        // Already closed — must not throw or otherwise misbehave.
        sandbox.document.fireEvent('keydown', { key: 'Escape' });
        expect(getRoot(sandbox).hidden).toBe(true);
    });
});
