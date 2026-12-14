import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';

// Every text field and select shares one look, defined once in app.css. Page
// and component rules may size or lay out a control, but restyling its
// border, radius or colours is how the Maintenance schedule select, the
// person page's "Merge into" field and the People search drifted apart.
const WEB_DIR = path.join(import.meta.dir, '..', 'web');
const CSS_PATH = path.join(WEB_DIR, 'static', 'app.css');

// Deliberate variants: the command palette's borderless field, and the
// viewer's moment panel, which is dark in both themes.
const ALLOWED_VARIANTS = ['.command-palette-input', '.moment-capture'];
const LOOK_PROPERTIES = /^(border|border-color|border-radius|background|background-color|color)$/;
const NON_TEXT_TYPES =
  /\[type=['"]?(checkbox|radio|range|file|color|hidden|button|submit|reset|image)/;
// Fields styled by class or id rather than by element name.
const FIELD_SELECTORS = ['#search', '.search-input', '.tag-search', '.face-move-input'];

function svelteFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return svelteFiles(full);
    return entry.name.endsWith('.svelte') ? [full] : [];
  });
}

function stylesheets() {
  const sheets = [{ file: 'web/static/app.css', css: fs.readFileSync(CSS_PATH, 'utf8') }];
  for (const file of svelteFiles(path.join(WEB_DIR, 'src'))) {
    const style = fs.readFileSync(file, 'utf8').match(/<style[^>]*>([\s\S]*?)<\/style>/);
    if (style) sheets.push({ file: path.relative(path.join(WEB_DIR, '..'), file), css: style[1] });
  }
  return sheets;
}

function targetsTextControl(selector) {
  const last = selector
    .replace(/:global\(([^)]*)\)/g, '$1')
    .trim()
    .split(/\s*[\s>+~]\s*/)
    .pop();
  if (NON_TEXT_TYPES.test(last)) return false;
  if (/(^|[^-\w#.])(input|select|textarea)(?![-\w])/.test(last)) return true;
  return FIELD_SELECTORS.some((field) =>
    new RegExp(`${field.replace('.', '\\.')}(?![-\\w])`).test(last),
  );
}

function restyledControls() {
  const offenders = [];
  for (const { file, css } of stylesheets()) {
    const source = css.replace(/\/\*[\s\S]*?\*\//g, '');
    for (const [, selectorText, body] of source.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      const selectors = selectorText.trim();
      if (selectors.startsWith(':where(')) continue; // the shared rule itself
      const targets = selectors
        .split(',')
        .filter((selector) => !ALLOWED_VARIANTS.some((variant) => selector.includes(variant)))
        .filter(targetsTextControl);
      if (!targets.length) continue;
      const restyled = body
        .split(';')
        .map((declaration) => declaration.split(':')[0].trim())
        .filter((property) => LOOK_PROPERTIES.test(property));
      if (restyled.length)
        offenders.push(`${file}: ${targets.join(', ')} { ${restyled.join(', ')} }`);
    }
  }
  return offenders;
}

describe('form controls', () => {
  test('one shared rule styles every text field and select', () => {
    const css = fs.readFileSync(CSS_PATH, 'utf8');
    expect(css).toMatch(
      /:where\(\s*input:not\([\s\S]*?\),\s*select,\s*textarea\s*\)\s*\{[^}]*min-height:\s*38px;[^}]*border:\s*1px solid var\(--border\);[^}]*border-radius:\s*8px;[^}]*background-color:\s*var\(--card-bg\);/,
    );
  });

  test('no page or component rule restyles a text field or select', () => {
    expect(restyledControls()).toEqual([]);
  });
});
