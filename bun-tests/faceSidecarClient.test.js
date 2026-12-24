import { afterEach, beforeEach, describe, expect, jest, test } from 'bun:test';
import { Buffer } from 'node:buffer';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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
