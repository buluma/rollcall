'use strict';

const store = require('./sqliteStore');

/**
 * Returns a function that alerts once per problem of a regular check. Call it
 * after each check with { key, title, body }, or with null when all is well.
 * What was alerted about is in the database, so restarts do not matter.
 *
 * @param {string} namespace - of the check in the database.
 * @param {((message: { title: string, body: string }) => Promise<boolean>) | null} alert -
 *   resolves to whether it was delivered.
 */
function createAlertOnce(namespace, alert) {
  // The problem last alerted about; undefined until it is read.
  let alerted;

  function lastAlert() {
    try {
      alerted ??= store.get(namespace, 'alerted') || '';
    } catch {
      // The database may be the very problem to alert about.
      alerted = '';
    }
    return alerted;
  }

  // An undelivered alert is not remembered, so the next check that fails sends
  // it again.
  return async function report(problem) {
    const key = problem?.key || '';
    if (key === lastAlert()) return;
    if (problem && !(await alert?.({ title: problem.title, body: problem.body }))) return;
    alerted = key;
    if (key) store.set(namespace, key, 'alerted');
    else store.remove(namespace, 'alerted');
  };
}

module.exports = { createAlertOnce };
