'use strict';

// Covers the P1 unified-viewer additions to public/lightbox.js from
// plans/ui-ux-polish.md §8: one consistent top-right action area
// (favorite/download/fit/fullscreen/details/close), an actual-size toggle
// for images, a fullscreen toggle reacting to the browser's own
// fullscreenchange event, and a live region announcing the current item.

const { buildDomSandbox, loadScripts } = require('./helpers/browserStub');

function findByClassName(container, className) {
  if (container.className === className) return container;
  for (const child of container.children || []) {
    const match = findByClassName(child, className);
    if (match) return match;
  }
  return null;
}

function setUp() {
  const { sandbox } = buildDomSandbox('index.html', {});
  loadScripts(sandbox, 'common.js', 'lightbox.js');
  return sandbox;
}

const makeFiles = () => [
  { url: '/media-files/a.jpg', type: 'image' },
  { url: '/media-files/b.mp4', type: 'video' },
];

function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe('lightbox.js unified viewer', () => {
  it('groups favorite/download/fit/fullscreen/details/close into one action area', () => {
    const sandbox = setUp();
    sandbox.window.openLightbox(makeFiles(), 0, {
      favorite: { isFavorite: () => false, onToggleFavorite: () => {} },
    });
    const root = findByClassName(sandbox.document.body, 'lightbox');
    const actions = findByClassName(root, 'lightbox-actions');

    expect(actions).not.toBeNull();
    expect(actions.children.map((c) => c.className)).toEqual([
      'lightbox-action-btn lightbox-fav',
      'lightbox-action-btn lightbox-info',
      'lightbox-action-btn lightbox-download',
      'lightbox-action-btn lightbox-source',
      'lightbox-action-btn lightbox-reveal',
      'lightbox-action-btn lightbox-reverse-search',
      'lightbox-action-btn lightbox-delete is-danger',
      'lightbox-action-btn lightbox-zoom-out',
      'lightbox-action-btn lightbox-fit',
      'lightbox-action-btn lightbox-zoom-in',
      'lightbox-action-btn lightbox-speed',
      'lightbox-action-btn lightbox-fullscreen',
      'lightbox-action-btn lightbox-close',
    ]);
  });

  it('searches the current photo from the toolbar and hides the action for video', () => {
    const sandbox = setUp();
    const selected = [];
    const files = makeFiles();
    sandbox.window.openLightbox(files, 0, { onReverseSearch: (file) => selected.push(file) });
    const root = findByClassName(sandbox.document.body, 'lightbox');
    const button = findByClassName(root, 'lightbox-action-btn lightbox-reverse-search');
    expect(button.hidden).toBe(false);
    sandbox.document.fireEvent('keydown', { key: 'ArrowRight' });
    expect(button.hidden).toBe(true);
    sandbox.document.fireEvent('keydown', { key: 'ArrowLeft' });
    button.fireEvent('click');
    expect(selected).toEqual([files[0]]);
    expect(root.hidden).toBe(true);
    sandbox.window.openLightbox(files, 0);
    expect(button.hidden).toBe(true);
  });

  it('sets the download link to the current file', () => {
    const sandbox = setUp();
    sandbox.window.openLightbox(makeFiles(), 0);
    const root = findByClassName(sandbox.document.body, 'lightbox');
    const downloadBtn = findByClassName(root, 'lightbox-action-btn lightbox-download');

    expect(downloadBtn.href).toBe('/media-files/a.jpg');
    expect(downloadBtn.download).toBe('a.jpg');

    sandbox.document.fireEvent('keydown', { key: 'ArrowRight' });
    expect(downloadBtn.href).toBe('/media-files/b.mp4');
    expect(downloadBtn.download).toBe('b.mp4');
  });

  it('exposes source, reveal, delete, zoom, and playback-speed controls', async () => {
    const sandbox = setUp();
    const files = [
      { url: '/media-files/a.jpg', type: 'image', sourceUrl: 'https://www.tiktok.com/v/1' },
      { url: '/media-files/b.mp4', type: 'video' },
    ];
    const onDelete = jest.fn().mockResolvedValue(false);
    sandbox.window.openLightbox(files, 0, { delete: { onDelete } });
    const root = findByClassName(sandbox.document.body, 'lightbox');
    const source = findByClassName(root, 'lightbox-action-btn lightbox-source');
    const reveal = findByClassName(root, 'lightbox-action-btn lightbox-reveal');
    const deleteBtn = findByClassName(root, 'lightbox-action-btn lightbox-delete is-danger');
    const zoomIn = findByClassName(root, 'lightbox-action-btn lightbox-zoom-in');
    const speed = findByClassName(root, 'lightbox-action-btn lightbox-speed');
    const stage = findByClassName(root, 'lightbox-stage');

    expect(source.href).toBe('https://www.tiktok.com/v/1');
    expect(reveal.href).toContain('tab=photos&reveal=');
    expect(deleteBtn.hidden).toBe(false);
    deleteBtn.fireEvent('click');
    await new Promise((resolve) => setImmediate(resolve));
    expect(onDelete).toHaveBeenCalledWith('/media-files/a.jpg');

    zoomIn.fireEvent('click');
    expect(stage.classList.contains('is-zoomed')).toBe(true);

    sandbox.document.fireEvent('keydown', { key: 'ArrowRight' });
    const video = findByClassName(stage, 'lightbox-media');
    expect(speed.hidden).toBe(false);
    speed.fireEvent('click');
    expect(video.playbackRate).toBe(1.5);
    expect(speed.textContent).toBe('1.5×');
    expect(speed.getAttribute('aria-label')).toBe('Playback speed 1.5 times');

    sandbox.window.openLightbox([{ url: '/media-files/c.mp4', type: 'video' }], 0);
    expect(speed.textContent).toBe('1×');
    expect(speed.getAttribute('aria-label')).toBe('Playback speed 1 times');
  });

  it('does not let stale delete cleanup re-enable a newer session button', async () => {
    const sandbox = setUp();
    const first = deferred();
    const second = deferred();
    sandbox.window.openLightbox(makeFiles(), 0, {
      delete: { onDelete: () => first.promise },
    });
    const root = findByClassName(sandbox.document.body, 'lightbox');
    const deleteBtn = findByClassName(root, 'lightbox-action-btn lightbox-delete is-danger');
    deleteBtn.fireEvent('click');
    expect(deleteBtn.disabled).toBe(true);

    sandbox.window.openLightbox(makeFiles(), 1, {
      delete: { onDelete: () => second.promise },
    });
    expect(deleteBtn.disabled).toBe(false);
    deleteBtn.fireEvent('click');
    expect(deleteBtn.disabled).toBe(true);

    first.resolve(false);
    await new Promise((resolve) => setImmediate(resolve));
    expect(deleteBtn.disabled).toBe(true);

    second.resolve(false);
    await new Promise((resolve) => setImmediate(resolve));
    expect(deleteBtn.disabled).toBe(false);
  });

  it('hides the fit/actual-size toggle for video and toggles it for images', () => {
    const sandbox = setUp();
    sandbox.window.openLightbox(makeFiles(), 0); // starts on the image
    const root = findByClassName(sandbox.document.body, 'lightbox');
    const fitBtn = findByClassName(root, 'lightbox-action-btn lightbox-fit');
    const stage = findByClassName(root, 'lightbox-stage');

    expect(fitBtn.hidden).toBe(false);
    expect(stage.classList.contains('is-actual-size')).toBe(false);

    fitBtn.fireEvent('click');
    expect(stage.classList.contains('is-actual-size')).toBe(true);
    expect(fitBtn.getAttribute('aria-pressed')).toBe('true');

    // Navigating to the video hides the toggle and resets actual-size
    // — a new file's own dimensions make the old choice meaningless.
    // The button's own pressed state/label have to reset along with
    // it, or it would keep reporting "Fit to screen" (pressed) on a
    // file that was never toggled at all.
    sandbox.document.fireEvent('keydown', { key: 'ArrowRight' });
    expect(fitBtn.hidden).toBe(true);
    expect(stage.classList.contains('is-actual-size')).toBe(false);
    expect(fitBtn.getAttribute('aria-pressed')).toBe('false');
    expect(fitBtn.getAttribute('aria-label')).toBe('Actual size');
  });

  it('reflects the browser fullscreenchange event on the fullscreen button', () => {
    const sandbox = setUp();
    sandbox.window.openLightbox(makeFiles(), 0);
    const root = findByClassName(sandbox.document.body, 'lightbox');
    const fullscreenBtn = findByClassName(root, 'lightbox-action-btn lightbox-fullscreen');
    expect(fullscreenBtn.getAttribute('aria-pressed')).toBe('false');

    // requestFullscreen isn't implemented in the real browser DOM this
    // stub models minimally — stub it here so the button's click
    // handler (toggleFullscreen) has something to call.
    root.requestFullscreen = jest.fn().mockResolvedValue(undefined);
    fullscreenBtn.fireEvent('click');
    expect(root.requestFullscreen).toHaveBeenCalledTimes(1);

    // Simulates the browser actually entering fullscreen on root in
    // response to that call — the meaningful logic under test past
    // this point is the fullscreenchange listener reacting to it, not
    // the Fullscreen API promise itself.
    sandbox.document.fullscreenElement = root;
    sandbox.document.fireEvent('fullscreenchange');

    expect(fullscreenBtn.getAttribute('aria-pressed')).toBe('true');
    expect(fullscreenBtn.getAttribute('aria-label')).toBe('Exit fullscreen');

    sandbox.document.fullscreenElement = null;
    sandbox.document.fireEvent('fullscreenchange');
    expect(fullscreenBtn.getAttribute('aria-pressed')).toBe('false');
    expect(fullscreenBtn.getAttribute('aria-label')).toBe('Fullscreen');
  });

  it('announces the current item through a live region on open and navigate', () => {
    const sandbox = setUp();
    sandbox.window.openLightbox(makeFiles(), 0);
    const root = findByClassName(sandbox.document.body, 'lightbox');
    const liveRegion = findByClassName(root, 'sr-only');

    expect(liveRegion.getAttribute('aria-live')).toBe('polite');
    expect(liveRegion.textContent).toBe('Image 1 of 2: a.jpg');

    sandbox.document.fireEvent('keydown', { key: 'ArrowRight' });
    expect(liveRegion.textContent).toBe('Video 2 of 2: b.mp4');
  });

  // getFocusable() used to tack a focusable <video controls> mediaEl
  // onto the end of its list, after closeBtn — but mediaEl actually sits
  // inside .lightbox-stage, between prevBtn and nextBtn in real DOM
  // order. That made the trap treat mediaEl as the "last" focusable
  // stop on a video, so Tab from the true last stop (closeBtn) wrapped
  // to mediaEl instead of back to prevBtn (the true first stop).
  describe('Tab trap wrap-around', () => {
    // 3 files, opened on the middle one — prevBtn/nextBtn are both
    // enabled there (unlike index 0 or the last index, where one of
    // them is legitimately .disabled and therefore excluded from the
    // trap by getFocusable()'s own filter, not a bug).
    const threeFiles = () => [
      { url: '/media-files/a.jpg', type: 'image' },
      { url: '/media-files/b.jpg', type: 'image' },
      { url: '/media-files/c.mp4', type: 'video' },
    ];

    function stubFocus(...els) {
      for (const el of els) el.focus = jest.fn();
    }

    it('wraps Tab from closeBtn back to prevBtn on an image (no mediaEl in the trap)', () => {
      const sandbox = setUp();
      sandbox.window.openLightbox(threeFiles(), 1); // middle file, an image
      const root = findByClassName(sandbox.document.body, 'lightbox');
      const prevBtn = findByClassName(root, 'lightbox-nav lightbox-prev');
      const closeBtn = findByClassName(root, 'lightbox-action-btn lightbox-close');
      stubFocus(prevBtn, closeBtn);

      sandbox.document.activeElement = closeBtn;
      sandbox.document.fireEvent('keydown', { key: 'Tab' });
      expect(prevBtn.focus).toHaveBeenCalledTimes(1);

      sandbox.document.activeElement = prevBtn;
      sandbox.document.fireEvent('keydown', { key: 'Tab', shiftKey: true });
      expect(closeBtn.focus).toHaveBeenCalledTimes(1);
    });

    it('still wraps between prevBtn and closeBtn on a video, with mediaEl reachable in between', () => {
      const sandbox = setUp();
      sandbox.window.openLightbox(threeFiles(), 2); // last file, the video — prevBtn enabled, nextBtn disabled
      const root = findByClassName(sandbox.document.body, 'lightbox');
      const prevBtn = findByClassName(root, 'lightbox-nav lightbox-prev');
      const closeBtn = findByClassName(root, 'lightbox-action-btn lightbox-close');
      stubFocus(prevBtn, closeBtn);

      sandbox.document.activeElement = closeBtn;
      sandbox.document.fireEvent('keydown', { key: 'Tab' });
      expect(prevBtn.focus).toHaveBeenCalledTimes(1); // not mediaEl

      sandbox.document.activeElement = prevBtn;
      sandbox.document.fireEvent('keydown', { key: 'Tab', shiftKey: true });
      expect(closeBtn.focus).toHaveBeenCalledTimes(1);
    });
  });
});
