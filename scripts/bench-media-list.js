'use strict';

const { parseArgs } = require('node:util');
const { performance } = require('node:perf_hooks');

function integer(value, minimum, name) {
  const parsed = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(parsed) || parsed < minimum) {
    throw new Error(`Invalid ${name}: expected an integer >= ${minimum}`);
  }
  return parsed;
}

function summarize(samples) {
  samples.sort((a, b) => a - b);
  const middle = Math.floor(samples.length / 2);
  const median = samples.length % 2 ? samples[middle] : (samples[middle - 1] + samples[middle]) / 2;
  const p95 = samples[Math.ceil(samples.length * 0.95) - 1];
  return `median=${median.toFixed(1)}ms p95=${p95.toFixed(1)}ms`;
}

async function main() {
  const { values } = parseArgs({
    options: {
      url: { type: 'string' },
      limit: { type: 'string', default: '60' },
      offsets: { type: 'string', default: '0,60,120' },
      runs: { type: 'string', default: '30' },
    },
  });
  if (!values.url) throw new Error('--url is required');
  const url = new URL('/api/media/media-list', values.url);
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('--url must use HTTP or HTTPS');
  const limit = integer(values.limit, 1, 'limit');
  const runs = integer(values.runs, 1, 'runs');
  const offsets = values.offsets.split(',').map((value) => integer(value, 0, 'offset'));
  const token = process.env.INDEXER_AUTH_TOKEN;
  const headers = token ? { 'X-Indexer-Token': token } : {};

  url.searchParams.set('limit', String(limit));
  for (const offset of offsets) {
    url.searchParams.set('offset', String(offset));
    const samples = [];
    let page;
    for (let run = -3; run < runs; run++) {
      const started = performance.now();
      const response = await fetch(url, {
        headers,
        redirect: 'error',
        signal: AbortSignal.timeout(60000),
      });
      if (!response.ok)
        throw new Error(`Media list returned HTTP ${response.status} at offset ${offset}`);
      page = await response.json();
      if (run >= 0) samples.push(performance.now() - started);
    }
    console.log(`offset=${offset} ${summarize(samples)} files=${page.files.length}/${page.total}`);
  }
}

main().catch((err) => {
  console.error(err.message);
  process.exitCode = 1;
});
