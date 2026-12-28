/* global Response */
import { afterEach, beforeEach, describe, expect, jest, test } from 'bun:test';
import { serve, sleep, spawn } from 'bun';
import { Buffer } from 'node:buffer';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import client from '../lib/faceSidecarClient.js';

function embedding(value = 0.1) {
  return Array.from({ length: 512 }, () => value);
}

function jsonResponse(body, ok = true, status = 200) {
  return {
    ok,
    status,
    json: jest.fn().mockResolvedValue(body),
  };
}

describe('faceSidecarClient under bun:test', () => {
  let tempFile;
  let originalFetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    tempFile = path.join(os.tmpdir(), `face-client-${Date.now()}-${Math.random()}.jpg`);
    fs.writeFileSync(tempFile, Buffer.from('fake-image'));
    globalThis.fetch = jest.fn();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    if (tempFile && fs.existsSync(tempFile)) fs.unlinkSync(tempFile);
  });

  test('parses ordered CLIP batch results and validates result count', async () => {
    globalThis.fetch
      .mockResolvedValueOnce(
        jsonResponse({
          results: [{ embedding: embedding(0.1) }, { error: 'image_decode_failed' }],
        }),
      )
      .mockResolvedValueOnce(jsonResponse({ results: [] }));
    const inputs = [Buffer.from('a'), Buffer.from('b')];
    const result = await client.embedImages(inputs, { url: 'http://faces.local' });
    expect(result.results[0].embedding).toBeInstanceOf(Float32Array);
    expect(result.results[1]).toEqual({ ok: false, error: 'image_decode_failed' });
    expect(globalThis.fetch.mock.calls[0][0]).toBe('http://faces.local/embed-image/batch');
    expect(JSON.parse(globalThis.fetch.mock.calls[0][1].body)).toEqual({
      images_b64: ['YQ==', 'Yg=='],
    });
    expect(await client.embedImages(inputs, { url: 'http://faces.local' })).toEqual({
      ok: false,
      error: 'bad_embedding_batch',
    });
  });

  test('normalizes sidecar URLs', () => {
    expect(client.normalizeUrl('http://127.0.0.1:8011///')).toBe('http://127.0.0.1:8011');
  });

  test('parses detect responses into Float32Array embeddings', async () => {
    globalThis.fetch.mockResolvedValue(
      jsonResponse({
        image_w: 640,
        image_h: 480,
        faces: [{ x: 1, y: 2, w: 80, h: 90, score: 0.93, embedding: embedding(0.2) }],
      }),
    );

    const result = await client.detectFaces(tempFile, { url: 'http://faces.local/' });

    expect(result.ok).toBe(true);
    expect(result.faces).toHaveLength(1);
    expect(result.faces[0].embedding).toBeInstanceOf(Float32Array);
    expect(result.faces[0].embedding).toHaveLength(512);
    expect(result.imageW).toBe(640);
    expect(globalThis.fetch).toHaveBeenCalledWith(
      'http://faces.local/detect',
      expect.objectContaining({ method: 'POST' }),
    );
  });

  test('returns ok false on network failures', async () => {
    globalThis.fetch.mockRejectedValue(new Error('boom'));

    const result = await client.detectFaces(tempFile, { url: 'http://faces.local/' });

    expect(result.ok).toBe(false);
    expect(result.error).toBe('boom');
  });

  test('parses valid cluster responses', async () => {
    globalThis.fetch.mockResolvedValue(
      jsonResponse({
        clusters: [{ member_idxs: [0, 1], centroid: embedding(0.3), face_count: 2 }],
        noise: [],
      }),
    );

    const result = await client.clusterFaces(
      [
        { embedding: new Float32Array(embedding(0.1)), qualityScore: 0.8 },
        { embedding: new Float32Array(embedding(0.2)), qualityScore: 0.7 },
      ],
      { url: 'http://faces.local/' },
    );

    expect(result.ok).toBe(true);
    expect(result.clusters[0].memberIdxs).toEqual([0, 1]);
    expect(result.clusters[0].centroid).toBeInstanceOf(Float32Array);
  });

  test('sends faces for clustering as packed 32-bit floats', async () => {
    globalThis.fetch.mockResolvedValue(jsonResponse({ clusters: [], noise: [0, 1] }));

    await client.clusterFaces(
      [
        { embedding: new Float32Array(embedding(0.1)), qualityScore: 0.8 },
        { embedding: embedding(0.2) },
      ],
      { url: 'http://faces.local/', eps: 0.98, minPoints: 3 },
    );

    const [url, init] = globalThis.fetch.mock.calls[0];
    expect(url).toBe(
      'http://faces.local/cluster-packed?dim=512&eps=0.98&min_points=3&quality_weighted_centroid=true',
    );
    expect(init.headers).toEqual({ 'Content-Type': 'application/octet-stream' });
    const view = new DataView(init.body.buffer, init.body.byteOffset, init.body.byteLength);
    expect(view.byteLength).toBe(2 * 513 * 4);
    const at = (index) => view.getFloat32(index * 4, true);
    expect([at(0), at(511), at(512), at(1023)]).toEqual([0.1, 0.1, 0.2, 0.2].map(Math.fround));
    // A face without a quality score counts half.
    expect([at(1024), at(1025)]).toEqual([0.8, 0.5].map(Math.fround));
  });

  test('sends JSON to a sidecar that does not know the packed form', async () => {
    globalThis.fetch
      .mockResolvedValueOnce(jsonResponse({ detail: 'Not Found' }, false, 404))
      .mockResolvedValueOnce(jsonResponse({ clusters: [], noise: [0] }));

    const result = await client.clusterFaces([{ embedding: embedding(0.1), qualityScore: 0.8 }], {
      url: 'http://faces.local/',
      eps: 0.98,
    });

    expect(result).toMatchObject({ ok: true, noise: [0] });
    const [url, init] = globalThis.fetch.mock.calls[1];
    expect(url).toBe('http://faces.local/cluster');
    expect(JSON.parse(init.body)).toMatchObject({
      faces: [{ embedding: embedding(0.1), quality_score: 0.8 }],
      eps: 0.98,
      quality_weighted_centroid: true,
    });
  });

  test('rejects cluster responses that do not cover every input face', async () => {
    globalThis.fetch.mockResolvedValue(
      jsonResponse({
        clusters: [{ member_idxs: [0], centroid: embedding(0.3), face_count: 1 }],
        noise: [],
      }),
    );

    const result = await client.clusterFaces(
      [
        { embedding: new Float32Array(embedding(0.1)), qualityScore: 0.8 },
        { embedding: new Float32Array(embedding(0.2)), qualityScore: 0.7 },
      ],
      { url: 'http://faces.local/' },
    );

    expect(result.ok).toBe(false);
    expect(result.error).toBe('cluster_coverage_mismatch');
  });

  test('detectFaces asks for embeddings unless told not to', async () => {
    globalThis.fetch.mockImplementation(async () => jsonResponse({ faces: [] }));

    await client.detectFaces(tempFile, { url: 'http://faces.local' });
    await client.detectFaces(tempFile, { url: 'http://faces.local', embed: false });
    await client.detectFaces(tempFile, { url: 'http://faces.local', embed: false, pathMode: true });

    const bodies = globalThis.fetch.mock.calls.map(([, init]) => JSON.parse(init.body));
    expect(bodies.map((body) => body.embed)).toEqual([undefined, false, false]);
    expect(bodies[2].path).toBe(tempFile);
  });

  test('embedImage sends the bytes as base64 and returns a Float32Array', async () => {
    globalThis.fetch.mockResolvedValue(jsonResponse({ embedding: embedding(0.3), dim: 512 }));

    const result = await client.embedImage(Buffer.from('jpeg-bytes'), {
      url: 'http://faces.local',
    });

    expect(result.ok).toBe(true);
    expect(result.embedding).toBeInstanceOf(Float32Array);
    expect(result.embedding).toHaveLength(512);
    const [url, init] = globalThis.fetch.mock.calls[0];
    expect(url).toBe('http://faces.local/embed-image');
    expect(JSON.parse(init.body)).toEqual({
      image_b64: Buffer.from('jpeg-bytes').toString('base64'),
    });
  });

  test('embedText posts the query text', async () => {
    globalThis.fetch.mockResolvedValue(jsonResponse({ embedding: embedding(0.1), dim: 512 }));

    const result = await client.embedText('red dress', { url: 'http://faces.local' });

    expect(result.ok).toBe(true);
    expect(result.embedding).toHaveLength(512);
    const [url, init] = globalThis.fetch.mock.calls[0];
    expect(url).toBe('http://faces.local/embed-text');
    expect(JSON.parse(init.body)).toEqual({ text: 'red dress' });
  });

  test('embedding calls reject a wrong-sized or non-numeric vector', async () => {
    globalThis.fetch.mockResolvedValueOnce(jsonResponse({ embedding: [0.1, 0.2], dim: 2 }));
    globalThis.fetch.mockResolvedValueOnce(
      jsonResponse({ embedding: [...embedding(0.1).slice(1), 'x'], dim: 512 }),
    );

    await expect(client.embedText('a', { url: 'http://faces.local' })).resolves.toEqual({
      ok: false,
      error: 'bad_embedding',
    });
    await expect(client.embedText('a', { url: 'http://faces.local' })).resolves.toEqual({
      ok: false,
      error: 'bad_embedding',
    });
  });

  test('embedding calls pass sidecar errors through', async () => {
    globalThis.fetch.mockResolvedValue(
      jsonResponse({ error: 'tagger not ready', code: 'tagger_not_ready' }, false, 503),
    );

    const result = await client.embedImage(Buffer.from('x'), { url: 'http://faces.local' });

    expect(result).toMatchObject({ ok: false, error: 'tagger_not_ready', status: 503 });
  });

  test('embedText refuses empty text without calling the sidecar', async () => {
    await expect(client.embedText('   ')).resolves.toEqual({ ok: false, error: 'text_required' });
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  test('ocrImage posts base64 to /ocr-vision and returns text, confidence and lines', async () => {
    globalThis.fetch.mockResolvedValue(
      jsonResponse({ result: { text: 'Lake Ellis', confidence: 0.93, lines: 1 } }),
    );

    const result = await client.ocrImage(Buffer.from('jpeg'), { url: 'http://faces.local' });

    expect(result).toEqual({ ok: true, text: 'Lake Ellis', confidence: 0.93, lines: 1 });
    const [url, init] = globalThis.fetch.mock.calls[0];
    expect(url).toBe('http://faces.local/ocr-vision');
    expect(JSON.parse(init.body)).toEqual({ image_b64: Buffer.from('jpeg').toString('base64') });
  });

  test('ocrImage treats a malformed result as an error and passes sidecar errors through', async () => {
    globalThis.fetch.mockResolvedValueOnce(jsonResponse({ result: { text: 5 } }));
    globalThis.fetch.mockResolvedValueOnce(
      jsonResponse({ error: 'no', code: 'vision_ocr_not_ready' }, false, 503),
    );

    await expect(client.ocrImage(Buffer.from('x'), { url: 'http://faces.local' })).resolves.toEqual(
      {
        ok: false,
        error: 'bad_ocr_result',
      },
    );
    await expect(
      client.ocrImage(Buffer.from('x'), { url: 'http://faces.local' }),
    ).resolves.toMatchObject({
      ok: false,
      error: 'vision_ocr_not_ready',
      status: 503,
    });
  });

  test('detectObjects posts base64 and the threshold to /detect-objects', async () => {
    const objects = [{ object: 'person', confidence: 0.8, x: 1, y: 2, w: 3, h: 4 }];
    globalThis.fetch.mockResolvedValue(jsonResponse({ objects }));

    const result = await client.detectObjects(Buffer.from('jpeg'), {
      url: 'http://faces.local',
      minConfidence: 0.4,
    });

    expect(result).toEqual({ ok: true, objects });
    const [url, init] = globalThis.fetch.mock.calls[0];
    expect(url).toBe('http://faces.local/detect-objects');
    expect(JSON.parse(init.body)).toEqual({
      image_b64: Buffer.from('jpeg').toString('base64'),
      confidence: 0.4,
    });
  });

  test('detectObjects treats a malformed result as an error', async () => {
    globalThis.fetch.mockResolvedValue(jsonResponse({}));

    await expect(
      client.detectObjects(Buffer.from('x'), { url: 'http://faces.local' }),
    ).resolves.toEqual({ ok: false, error: 'bad_objects_result' });
  });
});

// Bun drops a silent request after 300 s unless told not to, which cut long
// clustering runs short of ROLLCALL_CLUSTER_TIMEOUT_MS. The limit is read at
// startup, so a child process runs with a much shorter one.
test('a silent /cluster call may outlast the idle limit of Bun, but not its own timeout', async () => {
  const server = serve({
    port: 0,
    idleTimeout: 60,
    fetch: async () => {
      // Bun checks its limit every few seconds, so a 1 s limit acts after up to 8 s.
      await sleep(11_000);
      return Response.json({ clusters: [], noise: [0] });
    },
  });
  const cluster = async (timeoutMs) => {
    const child = spawn(
      [
        process.execPath,
        '-e',
        `const { clusterFaces } = require('./lib/faceSidecarClient');
        const faces = [{ embedding: new Array(512).fill(0.1) }];
        clusterFaces(faces, { url: '${server.url}', timeoutMs: ${timeoutMs} })
          .then(({ ok, error }) => console.log(JSON.stringify({ ok, error })));`,
      ],
      {
        cwd: path.join(import.meta.dir, '..'),
        env: { ...process.env, BUN_CONFIG_HTTP_IDLE_TIMEOUT: '1' },
      },
    );
    return JSON.parse(await child.stdout.text());
  };
  try {
    expect(await Promise.all([cluster(30_000), cluster(500)])).toEqual([
      { ok: true },
      { ok: false, error: 'timeout' },
    ]);
  } finally {
    await server.stop(true);
  }
}, 30_000);

// RC-137: a sidecar with no free slot answers 503 sidecar_busy. That says
// nothing about the file, so it must never look like a rejection: the indexer
// records a rejected file as done and does not try it again.
describe('a busy sidecar', () => {
  let server;
  let answers;
  let bodies;

  const busy = () =>
    Response.json(
      { error: 'inference capacity is busy, retry later', code: 'sidecar_busy' },
      { status: 503, headers: { 'Retry-After': '1' } },
    );
  const url = () => `http://127.0.0.1:${server.port}`;

  beforeEach(() => {
    bodies = [];
    server = serve({
      port: 0,
      fetch: async (req) => {
        // Port scanners on a developer's machine may send a GET.
        if (req.method !== 'POST') return new Response();
        bodies.push(await req.text());
        return (answers.length > 1 ? answers.shift() : answers[0])();
      },
    });
  });
  afterEach(() => server.stop(true));

  test('is asked again after the wait it names, with the same request', async () => {
    answers = [busy, busy, () => Response.json({ embedding: embedding(), dim: 512 })];
    const started = Date.now();

    const result = await client.embedImage(Buffer.from('jpeg'), { url: url() });

    expect(result.ok).toBe(true);
    expect(bodies).toHaveLength(3);
    expect(new Set(bodies).size).toBe(1);
    expect(Date.now() - started).toBeGreaterThanOrEqual(1900);
  });

  test('is given up on after the timeout, like one that never answered', async () => {
    answers = [busy];

    const result = await client.embedImage(Buffer.from('jpeg'), { url: url(), timeoutMs: 1500 });

    expect(result).toEqual({ ok: false, error: 'sidecar_busy' });
    expect(bodies).toHaveLength(2);
  });

  test('is told apart from other errors, which are not retried', async () => {
    answers = [
      () => Response.json({ error: 'no model', code: 'tagger_not_ready' }, { status: 503 }),
    ];

    const result = await client.embedImage(Buffer.from('jpeg'), { url: url() });

    expect(result).toMatchObject({ ok: false, error: 'tagger_not_ready', status: 503 });
    expect(bodies).toHaveLength(1);
  });
});
