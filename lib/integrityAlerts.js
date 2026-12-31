'use strict';

const store = require('./sqliteStore');
const transport = require('./fetchTransport');
const logger = require('./logger');

const NAMESPACE = 'integrity-alerted';
const TIMEOUT_MS = 10000;
const SEE_LIST = 'Open Maintenance in Rollcall for the list.';

function validateUrl(value) {
  const url = URL.canParse(value) ? new URL(value) : null;
  if (!url || !/^https?:$/.test(url.protocol) || url.pathname === '/')
    throw new Error(
      'ROLLCALL_NTFY_URL must be an http(s) ntfy topic URL, like https://ntfy.sh/topic',
    );
  return url.href;
}

function describe(report, known) {
  const added = report.missing.filter((rel) => !known.missing.includes(rel)).length;
  const unreachable = [...report.offline, ...report.unreadable];
  const blocked = unreachable.filter((rel) => !known.unreachable.includes(rel)).length;
  const lines = [];
  if (added)
    lines.push(
      `${added} media ${added === 1 ? 'file is' : 'files are'} newly missing (${report.missing.length} missing in total).`,
    );
  if (blocked)
    lines.push(
      `${blocked} ${blocked === 1 ? 'folder or file' : 'folders or files'} could not be read, so nothing in them was checked.`,
    );
  if (!lines.length) return null;
  return {
    title: added ? 'Rollcall: media files missing' : 'Rollcall: media storage unreadable',
    body: [...lines, SEE_LIST].join(' '),
  };
}

// Returns a function that sends { title, body } to an ntfy topic and resolves to
// whether that worked, or null without a topic. Alerts leave the app, so they
// carry counts and never paths: a name could belong to a Vault item.
function createNtfySender(topicUrl, what, { priority = 'high', tags = 'warning' } = {}) {
  if (!topicUrl) return null;
  const url = validateUrl(topicUrl);

  return async function send({ title, body }) {
    try {
      await transport.post(url, body, {
        headers: { Title: title, Priority: priority, Tags: tags },
        timeout: TIMEOUT_MS,
      });
      return true;
    } catch (error) {
      logger.warn(`${what} could not be sent: ${error.message}`);
      return false;
    }
  };
}

// Sends an ntfy alert when an integrity check finds losses it has not alerted
// about yet.
function createIntegrityAlerts(topicUrl) {
  const send = createNtfySender(topicUrl, 'Integrity alert');
  if (!send) return null;

  return async function onFinished({ report, error }) {
    if (error) {
      await send({
        title: 'Rollcall: media check failed',
        body: "The media integrity check stopped with an error, so missing files would go unnoticed. See Rollcall's log.",
      });
      return;
    }
    const known = store.get(NAMESPACE) || { missing: [], unreachable: [] };
    const alert = describe(report, known);
    // An undelivered alert leaves the baseline alone, so the next check sends it again.
    if (alert && !(await send(alert))) return;
    const unreachable = [...report.offline, ...report.unreadable];
    store.set(NAMESPACE, {
      // Files in storage that cannot be read are not reported missing. Keep the
      // known ones, or they would count as new losses once it is back.
      missing: unreachable.length
        ? [...new Set([...known.missing, ...report.missing])]
        : report.missing,
      unreachable,
    });
  };
}

module.exports = { createIntegrityAlerts, createNtfySender };
