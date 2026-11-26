'use strict';

// Pure argument handling for scripts/e2e-smoke.js, kept apart from the runner
// so it can be unit-tested without starting servers or a browser.

function parseScenarioArgs(argv) {
  const names = [];
  let list = false;
  for (const arg of argv) {
    if (arg === '--list') list = true;
    else if (arg.startsWith('-')) throw new Error(`Unknown option: ${arg}`);
    else names.push(...arg.split(',').filter(Boolean));
  }
  return { list, names };
}

// Selected scenarios keep their declaration order: later scenarios share the
// fixture with earlier ones, so the full run's order is the reference.
function selectScenarios(scenarios, names) {
  if (names.length === 0) return scenarios;
  const wanted = new Set(names.map((name) => name.toLowerCase()));
  const known = new Set(scenarios.map((scenario) => scenario.name));
  const unknown = names.filter((name) => !known.has(name.toLowerCase()));
  if (unknown.length > 0) {
    throw new Error(
      `Unknown e2e scenario(s): ${unknown.join(', ')}. Valid: ${scenarios.map((s) => s.name).join(', ')}`,
    );
  }
  return scenarios.filter((scenario) => wanted.has(scenario.name));
}

module.exports = { parseScenarioArgs, selectScenarios };
