'use strict';

// Covers the P1 accessibility/responsive QA pass from plans/ui-ux-polish.md
// §10: contrast fixes for --favorite (was failing WCAG AA against a white
// card background), reduced-motion support for hover-autoplay video and the
// lightbox's meta-panel slide, a missing accessible name, 40x40 hit targets
// on a few controls that predate the P0/P1 sweeps, and the Overview control
// row wrapping instead of overflowing at phone width.

const fs = require('fs');
const path = require('path');

// The SvelteKit web app (web/) is the only UI, so these checks read its
// stylesheet and components.
const WEB_DIR = path.join(__dirname, '..', 'web');
const CSS_PATH = path.join(WEB_DIR, 'static', 'app.css');

function contrast(hexA, hexB) {
  const lum = (hex) => {
    const c = hex
      .match(/\w\w/g)
      .map((x) => parseInt(x, 16) / 255)
      .map((v) => (v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)));
    return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
  };
  const [l1, l2] = [lum(hexA), lum(hexB)].sort((a, b) => b - a);
  return (l1 + 0.05) / (l2 + 0.05);
}

describe('color contrast (WCAG AA)', () => {
  const css = fs.readFileSync(CSS_PATH, 'utf8');

  test('--favorite passes 4.5:1 text contrast against --card-bg in both themes', () => {
    // Two real definitions exist (:root, then the dark override) — take
    // them by declaration order rather than searching for the
    // "@media (prefers-color-scheme: dark)" text, which also appears
    // inside a comment earlier in the file (the :root block's own
    // --favorite comment references it) and would match that instead.
    const [light, dark] = [...css.matchAll(/^\s*--favorite:\s*(#[0-9a-f]{6});/gim)].map(
      (m) => m[1],
    );

    expect(contrast(light, '#ffffff')).toBeGreaterThanOrEqual(4.5); // light --card-bg
    expect(contrast(dark, '#1c1c1f')).toBeGreaterThanOrEqual(4.5); // dark --card-bg
  });

  test('controls fixed against a permanent dark surface use --favorite-on-dark, not the theme-aware token', () => {
    expect(css).toMatch(
      /\.person-fav-btn\[aria-pressed=['"]true['"]\]\s*{\s*color:\s*var\(--favorite-on-dark\)/,
    );
    expect(css).toMatch(
      /\.lightbox-fav\[aria-pressed=['"]true['"]\]\s*{\s*color:\s*var\(--favorite-on-dark\)/,
    );
  });

  test('focus ring meets non-text contrast against the card background', () => {
    // #60a5fa was only 2.54:1 against --card-bg (#fff), below the 3:1
    // WCAG non-text contrast minimum; #dc2626 is 4.83:1.
    expect(css).toContain('--focus-ring: #dc2626');
  });
});

describe('reduced motion', () => {
  let hoverPlay;
  let savedWindow;

  beforeAll(async () => {
    ({ hoverPlay } = await import(path.join(WEB_DIR, 'src', 'lib', 'hover-play.js')));
  });

  beforeEach(() => {
    savedWindow = globalThis.window;
  });

  afterEach(() => {
    globalThis.window = savedWindow;
  });

  function hoverVideo(prefersReduced) {
    globalThis.window = { matchMedia: () => ({ matches: prefersReduced }) };
    const listeners = {};
    const video = {
      muted: false,
      paused: true,
      currentTime: 0,
      addEventListener: (type, listener) => (listeners[type] = listener),
      removeEventListener() {},
      play() {
        this.paused = false;
        return Promise.resolve();
      },
      pause() {
        this.paused = true;
      },
      fire: (type) => listeners[type](),
    };
    hoverPlay(video);
    return video;
  }

  test('hoverPlay skips autoplay when the user prefers reduced motion', () => {
    const video = hoverVideo(true);
    video.fire('mouseenter');
    expect(video.paused).toBe(true); // never started
  });

  test('hoverPlay still autoplays on hover by default', () => {
    const video = hoverVideo(false);
    video.fire('mouseenter');
    expect(video.paused).toBe(false);
    expect(video.muted).toBe(true);
  });

  test('the lightbox stage-slide transition is disabled under prefers-reduced-motion', () => {
    const css = fs.readFileSync(CSS_PATH, 'utf8');
    const block = css.slice(css.indexOf('@media (prefers-reduced-motion: reduce)'));
    expect(block).toMatch(/\.lightbox-stage\s*{\s*transition:\s*none/);
  });
});

describe('accessible names and hit targets', () => {
  test('the person-detail rename button has an explicit accessible name', () => {
    const page = fs.readFileSync(
      path.join(WEB_DIR, 'src', 'routes', 'person', '[id]', '+page.svelte'),
      'utf8',
    );
    expect(page).toMatch(/<button class="rename-btn"[^>]*aria-label="Rename this person"/);
  });

  test('sidebar toggle, header rename, and person-nav buttons meet the 40x40 minimum', () => {
    const css = fs.readFileSync(CSS_PATH, 'utf8');
    for (const selector of ['.sidebar-toggle', '.rename-btn', '.person-nav-btns button']) {
      const rule = css.match(new RegExp(`${selector.replace(/[.]/g, '\\.')}\\s*{([^}]*)}`));
      expect(rule).not.toBeNull();
      expect(rule[1]).toMatch(/min-width:\s*var\(--control-size\)/);
      expect(rule[1]).toMatch(/min-height:\s*var\(--control-size\)/);
    }
  });
});

describe('responsive: Overview control row', () => {
  test('wraps instead of overflowing at phone width', () => {
    const css = fs.readFileSync(CSS_PATH, 'utf8');
    const rule = css.match(/\.overview-controls\s*{([^}]*)}/);
    expect(rule).not.toBeNull();
    expect(rule[1]).toMatch(/flex-wrap:\s*wrap/);
  });
});
