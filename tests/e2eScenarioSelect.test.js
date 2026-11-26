'use strict';

// The browser smoke runner (scripts/e2e-smoke.js) accepts scenario names so a
// local run can focus on one area. CI runs it with no arguments, which must
// keep running every scenario in declaration order.

const { parseScenarioArgs, selectScenarios } = require('../scripts/e2e-scenario-select');

const SCENARIOS = [
  { name: 'core', run: () => {} },
  { name: 'sidebar', run: () => {} },
  { name: 'duplicates', run: () => {} },
  { name: 'palette', run: () => {} },
];

describe('e2e scenario selection', () => {
  test('no names selects every scenario in order', () => {
    expect(selectScenarios(SCENARIOS, []).map((s) => s.name)).toEqual([
      'core',
      'sidebar',
      'duplicates',
      'palette',
    ]);
  });

  test('named scenarios run in declaration order, case-insensitively, once each', () => {
    expect(
      selectScenarios(SCENARIOS, ['Palette', 'sidebar', 'SIDEBAR']).map((s) => s.name),
    ).toEqual(['sidebar', 'palette']);
  });

  test('unknown names are rejected with the valid list', () => {
    expect(() => selectScenarios(SCENARIOS, ['sidebar', 'nope', 'Duplicate'])).toThrow(
      'Unknown e2e scenario(s): nope, Duplicate. Valid: core, sidebar, duplicates, palette',
    );
  });

  test('arguments accept spaces or commas and a --list flag', () => {
    expect(parseScenarioArgs(['sidebar,palette', 'duplicates'])).toEqual({
      list: false,
      names: ['sidebar', 'palette', 'duplicates'],
    });
    expect(parseScenarioArgs(['--list'])).toEqual({ list: true, names: [] });
    expect(parseScenarioArgs([])).toEqual({ list: false, names: [] });
  });

  test('unknown flags are rejected', () => {
    expect(() => parseScenarioArgs(['--only=sidebar'])).toThrow('Unknown option: --only=sidebar');
  });
});
