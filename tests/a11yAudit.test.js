'use strict';

// Covers the P1 accessibility/responsive QA pass from plans/ui-ux-polish.md
// §10: contrast fixes for --favorite (was failing WCAG AA against a white
// card background), reduced-motion support for hover-autoplay video and the
// lightbox's meta-panel slide, a missing accessible name, 40x40 hit targets
// on a few controls that predate the P0/P1 sweeps, and the Overview control
// row wrapping instead of overflowing at phone width.

const fs = require('fs');
const path = require('path');
const { buildDomSandbox, loadScripts } = require('./helpers/browserStub');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');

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
    const css = fs.readFileSync(path.join(PUBLIC_DIR, 'app.css'), 'utf8');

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
});

describe('reduced motion', () => {
    function loadCommon(prefersReduced) {
        const { sandbox, elements } = buildDomSandbox('index.html', {
            window: {
                matchMedia: () => ({
                    matches: prefersReduced,
                    addEventListener() {},
                    removeEventListener() {},
                }),
            },
        });
        loadScripts(sandbox, 'common.js');
        void elements;
        return sandbox;
    }

    test('wireHoverPlay skips autoplay when the user prefers reduced motion', () => {
        const sandbox = loadCommon(true);
        const video = sandbox.document.createElement('video');
        sandbox.wireHoverPlay(video);

        video.fireEvent('mouseenter');
        expect(video.paused).toBe(true); // never started
    });

    test('wireHoverPlay still autoplays on hover by default', () => {
        const sandbox = loadCommon(false);
        const video = sandbox.document.createElement('video');
        sandbox.wireHoverPlay(video);

        video.fireEvent('mouseenter');
        expect(video.paused).toBe(false);
    });

    test('the lightbox stage-slide transition is disabled under prefers-reduced-motion', () => {
        const css = fs.readFileSync(path.join(PUBLIC_DIR, 'app.css'), 'utf8');
        const block = css.slice(css.indexOf('@media (prefers-reduced-motion: reduce)'));
        expect(block).toMatch(/\.lightbox-stage\s*{\s*transition:\s*none/);
    });
});

describe('accessible names and hit targets', () => {
    test('the person-detail rename button has an explicit accessible name', () => {
        const html = fs.readFileSync(path.join(PUBLIC_DIR, 'person.html'), 'utf8');
        expect(html).toMatch(/id="person-rename-btn"[^>]*aria-label="Rename this person"/);
    });

    test('sidebar toggle, header rename, and person-nav buttons meet the 40x40 minimum', () => {
        const css = fs.readFileSync(path.join(PUBLIC_DIR, 'app.css'), 'utf8');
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
        const css = fs.readFileSync(path.join(PUBLIC_DIR, 'app.css'), 'utf8');
        const rule = css.match(/\.overview-controls\s*{([^}]*)}/);
        expect(rule).not.toBeNull();
        expect(rule[1]).toMatch(/flex-wrap:\s*wrap/);
    });
});
