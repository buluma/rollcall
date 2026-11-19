import { afterEach, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { hoverPlay } from '../web/src/lib/hover-play.js';

// The SvelteKit web app (web/) is the only UI, so these checks read its
// stylesheet and components.
const WEB_DIR = path.join(import.meta.dir, '..', 'web');
const savedWindow = globalThis.window;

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

describe('accessibility audit under bun:test', () => {
  const css = fs.readFileSync(path.join(WEB_DIR, 'static', 'app.css'), 'utf8');

  afterEach(() => {
    globalThis.window = savedWindow;
  });

  test('--favorite passes text contrast against --card-bg in both themes', () => {
    const [light, dark] = [...css.matchAll(/^\s*--favorite:\s*(#[0-9a-f]{6});/gim)].map(
      (match) => match[1],
    );
    expect(contrast(light, '#ffffff')).toBeGreaterThanOrEqual(4.5);
    expect(contrast(dark, '#1c1c1f')).toBeGreaterThanOrEqual(4.5);
  });

  test('dark-surface favorite controls use --favorite-on-dark', () => {
    expect(css).toMatch(
      /\.person-fav-btn\[aria-pressed=['"]true['"]\]\s*{\s*color:\s*var\(--favorite-on-dark\)/,
    );
    expect(css).toMatch(
      /\.lightbox-fav\[aria-pressed=['"]true['"]\]\s*{\s*color:\s*var\(--favorite-on-dark\)/,
    );
  });

  test('hoverPlay skips autoplay when reduced motion is preferred', () => {
    const video = hoverVideo(true);
    video.fire('mouseenter');
    expect(video.paused).toBe(true);
  });

  test('hoverPlay autoplays on hover by default', () => {
    const video = hoverVideo(false);
    video.fire('mouseenter');
    expect(video.paused).toBe(false);
    expect(video.muted).toBe(true);
  });

  test('the lightbox stage-slide transition is disabled under reduced motion', () => {
    const block = css.slice(css.indexOf('@media (prefers-reduced-motion: reduce)'));
    expect(block).toMatch(/\.lightbox-stage\s*{\s*transition:\s*none/);
  });

  test('the person-detail rename button has an explicit accessible name', () => {
    const page = fs.readFileSync(
      path.join(WEB_DIR, 'src', 'routes', 'person', '[id]', '+page.svelte'),
      'utf8',
    );
    expect(page).toMatch(/<button class="rename-btn"[^>]*aria-label="Rename this person"/);
  });

  test('sidebar and person navigation controls meet the 40x40 minimum', () => {
    for (const selector of ['.sidebar-toggle', '.rename-btn', '.person-nav-btns button']) {
      const rule = css.match(new RegExp(`${selector.replace(/[.]/g, '\\.')}\\s*{([^}]*)}`));
      expect(rule).not.toBeNull();
      expect(rule[1]).toMatch(/min-width:\s*var\(--control-size\)/);
      expect(rule[1]).toMatch(/min-height:\s*var\(--control-size\)/);
    }
  });

  test('Overview controls wrap at phone width', () => {
    const rule = css.match(/\.overview-controls\s*{([^}]*)}/);
    expect(rule).not.toBeNull();
    expect(rule[1]).toMatch(/flex-wrap:\s*wrap/);
  });
});
