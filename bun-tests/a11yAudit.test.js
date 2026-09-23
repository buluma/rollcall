import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { buildDomSandbox, loadScripts } = require('../tests/helpers/browserStub.js');
const PUBLIC_DIR = path.join(import.meta.dir, '..', 'public');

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
  const css = fs.readFileSync(path.join(PUBLIC_DIR, 'app.css'), 'utf8');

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

  test('wireHoverPlay skips autoplay when reduced motion is preferred', () => {
    const { sandbox } = buildDomSandbox('index.html', {
      window: {
        matchMedia: () => ({
          matches: true,
          addEventListener() {},
          removeEventListener() {},
        }),
      },
    });
    loadScripts(sandbox, 'common.js');
    const video = sandbox.document.createElement('video');
    sandbox.wireHoverPlay(video);
    video.fireEvent('mouseenter');
    expect(video.paused).toBe(true);
  });

  test('wireHoverPlay autoplays on hover by default', () => {
    const { sandbox } = buildDomSandbox('index.html', {
      window: {
        matchMedia: () => ({
          matches: false,
          addEventListener() {},
          removeEventListener() {},
        }),
      },
    });
    loadScripts(sandbox, 'common.js');
    const video = sandbox.document.createElement('video');
    sandbox.wireHoverPlay(video);
    video.fireEvent('mouseenter');
    expect(video.paused).toBe(false);
    expect(video.muted).toBe(true);
  });

  test('the lightbox stage-slide transition is disabled under reduced motion', () => {
    const block = css.slice(css.indexOf('@media (prefers-reduced-motion: reduce)'));
    expect(block).toMatch(/\.lightbox-stage\s*{\s*transition:\s*none/);
  });

  test('the person-detail rename button has an explicit accessible name', () => {
    const html = fs.readFileSync(path.join(PUBLIC_DIR, 'person.html'), 'utf8');
    expect(html).toMatch(/id="person-rename-btn"[^>]*aria-label="Rename this person"/);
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
